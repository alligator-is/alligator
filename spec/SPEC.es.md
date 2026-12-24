<!-- Translation of spec/SPEC.md, draft 0.111, git blob bf37452c9f56bb1db8db00e8bddfd41b35706235. The German original applies. To see what changed in it since: git diff bf37452c9f56bb1db8db00e8bddfd41b35706235 HEAD:spec/SPEC.md -->
# Alligator v2 – Especificación del protocolo (borrador 0.111)

Objetivo: RPC cifrado entre pares (peer-to-peer) con **tráfico mínimo**, implementable de forma
nativa en Rust, Go y JS/TS sin FFI. Sucesor de Alligator 1.x (secret-handshake +
box-stream + muxrpc + msgpack).

Componentes:

| Capa          | Elección                                                     |
|---------------|--------------------------------------------------------------|
| Identidad     | Ed25519 + clave ML-KEM-768 estática (perfil `pq`), ID de par con prefijo multicodec, forma textual base32 |
| Ubicación     | Multiaddr (binaria en el protocolo)                          |
| Difusión      | registros de direcciones firmados (COSE_Sign1) con número de secuencia |
| Handshake     | Noise `IK` (`Noise_IK_25519_ChaChaPoly_BLAKE2s`); en el perfil predeterminado `pq`, además ML-KEM-768 para confidencialidad **y** autenticación |
| Codificación  | CBOR (RFC 8949) con un modelo de valores fijo (5.4), frames como secuencia CBOR (RFC 8742) |
| Modelo de llamada | una primitiva: argumentos, flujo de entrada/salida opcional, resultado; más `notify` |
| Derechos      | tokens Biscuit (Datalog v3.0), verificados localmente, en caché por hash; roots híbridos con sello ML-DSA-65 |
| Metadatos     | niveles de padding y tráfico de cobertura (sección 5.3), ID ocultos en el descubrimiento |
| Esquema       | CDDL (RFC 8610), véase el Anexo C; esquemas de argumentos de los métodos en `$describe` (7.2) |
| Administración | API de administración, formato textual de los tokens, archivo de clave del root (sección 11) |
| Conexiones    | gestor de conexiones, alcanzabilidad, relay, hole punching, balanceo de carga (sección 13) |
| Protección de datos | valores por defecto, plazos de conservación, registros seudónimos, acceso y supresión (sección 14) |
| Workflows     | opcional, aún abierto: conectar funciones como un grafo y ofrecerlas como un nuevo método (sección 12) |
| Seguridad     | modelo de amenazas, límites y protección poscuántica en la sección 9 |

Las palabras clave DEBE, DEBERÍA y PUEDE se interpretan como MUST, SHOULD y MAY en la RFC 2119.
La compatibilidad con las claves y direcciones anteriores de Alligator **no** es un objetivo.

---

## 1. Identidad

- Cada nodo tiene un par de claves Ed25519. Solo se almacena la semilla de 32 bytes
  (permisos de archivo `0600`, o en el llavero del SO, o bien cifrada con una frase de
  contraseña; el formato del archivo de semilla está en 11.4).
- En el perfil `pq`, cada nodo tiene además un **par de claves ML-KEM-768 estático**
  (FIPS 203). Se deriva de la misma semilla, de modo que sigue habiendo un solo secreto:

  ```
  (d ‖ z)  = HKDF(seed, "alligator/2 mlkem", 64 bytes)   ; HKDF como en la sección 4.1
  (ek, dk) = ML-KEM-768.KeyGen_internal(d, z)
  ```

  Más exactamente: el HKDF de la especificación de Noise con HMAC-BLAKE2s, chaining key = semilla,
  entrada = los bytes de la etiqueta, dos salidas de 32 bytes cada una (`d` y luego `z`).
  Vectores de prueba en `vectors/identity.json`.

  ML-KEM es seguro frente a textos cifrados elegidos (IND-CCA2). Por ello, la clave estática
  puede reutilizarse de forma permanente.
- **ID de par** (binario), según el perfil:

  | Perfil | Estructura | Longitud |
  |---|---|---|
  | `classic` | `0xED 0x01` (multicodec ed25519-pub) ‖ clave pública Ed25519 | 34 bytes |
  | `pq` | `0x81 0x80 0xC0 0x01` (varint, multicodec `0x300001`) ‖ clave pública Ed25519 ‖ BLAKE2s-256(ML-KEM-`ek`) | 68 bytes |

  - El código `0x300001` está en el área de uso privado de la tabla multicodec y rige
    de forma permanente.
  - El hash vincula la clave ML-KEM con el ID de par. Quien reciba una clave estática
    DEBE verificarla contra el hash.
  - Los demás prefijos DEBEN rechazarse mientras no se especifique ningún otro esquema.
    El prefijo permite cambiar de algoritmo más adelante sin romper
    el protocolo.
- Un ID de par DEBE rechazarse si la clave pública no está codificada canónicamente
  (`y` ≥ p) o representa un punto de orden pequeño. Con X25519-DH, tales claves producen
  un resultado formado únicamente por ceros. También DEBE rechazarse si la
  clave tiene una componente de torsión (`[L]A ≠ O`, siendo L el orden del grupo base); esto
  se aplica igualmente a los ID de root (8.11). Una clave `a·B` generada auténticamente nunca
  tiene ninguna.
- **Firmas Ed25519** fuera de Noise y Biscuit (registros de direcciones 2, revocaciones
  8.8): se verifican según la RFC 8032 sin cofactor, `[s]B = R + [k]A`. `s` DEBE ser menor
  que L, y R y A DEBEN estar codificados canónicamente. Una implementación cuya
  biblioteca solo verifique con cofactor (p. ej., noble en JS) DEBE exigir además que R
  no tenga componente de torsión; junto con la regla para las claves, todas deciden entonces
  igual. R = elemento neutro está permitido (`vectors/address-record.json`, `parse_valid`).
- Los ID de par se comparan siempre sobre todos los bytes, nunca mediante la clave X25519
  derivada. La aplicación Edwards → Montgomery depende solo de `y`, por lo que
  `P` y `−P` dan la misma clave X25519. Así pues, quien posea la clave privada de `P`
  también puede hacerse pasar por `−P`. Esto es inocuo, porque ambos ID solo pueden
  pertenecer al mismo propietario y los tokens están ligados al ID de par completo.
- **Forma textual**: multibase `b` + base32 (RFC 4648, en minúsculas, sin padding),
  56 caracteres (`classic`) o 110 caracteres (`pq`). Es inequívoca con independencia de
  mayúsculas y minúsculas. Como etiqueta DNS (≤ 63 caracteres) solo cabe la forma `classic`. El
  protocolo no lo necesita: pkarr usa la clave Ed25519 y mDNS un
  ID oculto (sección 2). La forma textual no lleva suma de comprobación: un error al teclear nunca
  lleva a otro nodo, solo a un error. Unos 15 de cada 16 errores en la parte Ed25519 se detectan ya
  al leer (reglas de arriba); uno en la parte del hash, al conectar (4.1).
- Un nodo DEBERÍA usar una semilla propia por cada red (`appKey`). De lo contrario, se le puede
  reconocer entre redes distintas.
- La clave estática de Noise se deriva de la clave Ed25519
  (como en libsodium `crypto_sign_ed25519_*_to_curve25519`):
  - privada: `clamp(SHA-512(seed)[0..32])`
  - pública: Edwards → Montgomery (`u = (1+y)/(1−y)`)
  El uso compartido de una clave para Ed25519 y X25519 se considera seguro
  (Thormarker 2021) y está muy extendido (libsodium, age).
- Las claves de nodo son **reemplazables**. La confianza duradera reside en las
  claves root de los tokens Biscuit (sección 8). Un cambio de clave significa:
  emitir un token nuevo y revocar el antiguo.
- Las claves root DEBERÍAN guardarse sin conexión o en hardware. En el perfil `pq`, un
  root tiene además una clave ML-DSA-65 (sección 8.11). Las YubiKeys solo pueden guardar la
  parte Ed25519; la parte ML-DSA se guarda cifrada y sin conexión, o en un HSM con
  ML-DSA. Un root válido para varios nodos NO DEBE residir en un nodo.
  Para el caso de emergencia, véase la sección 9.4.

### 1.1 Perfiles

| Perfil | Handshake | Tamaño del handshake |
|---|---|---|
| `pq` (**predeterminado**) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` + tres intercambios ML-KEM-768 en las payloads de HELLO (sección 4.1) | 4720 bytes (clave conocida), con el nivel de metadatos 1: 4994 bytes |
| `classic` (opción) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` | 222 bytes, con el nivel de metadatos 1: 498 bytes |

- Una red usa exactamente un perfil. El nombre del perfil figura en el prologue (sección 4),
  por lo que nodos con perfiles distintos no pueden establecer una conexión.
- `pq` protege contra los ordenadores cuánticos, y lo hace de forma híbrida: un atacante debe
  romper tanto X25519 como ML-KEM.
  - **Confidencialidad**, también frente al descifrado posterior de tráfico grabado
    («harvest now, decrypt later»), con forward secrecy.
  - **Autenticación de ambos pares** mediante sus claves ML-KEM estáticas.
  - **Derechos**: los roots firman además los tokens con ML-DSA-65 (sección 8.11).
- El coste adicional solo se produce al establecer la conexión. Las llamadas y la inactividad
  cuestan lo mismo en ambos perfiles.
- `classic` está pensado únicamente para redes cuyos enlaces son muy limitados y cuyos contenidos
  no necesitan permanecer confidenciales durante años.
- En el perfil `classic`, todo es clásico (Ed25519/X25519).
- También en el perfil `pq`, la payload del 1.er mensaje (HELLO_I con el ID de par del
  iniciador) está cifrada solo de forma clásica. Por tanto, un futuro ordenador cuántico podría
  atribuir handshakes grabados a sus iniciadores, pero no descifrar el contenido de la
  conexión.

## 2. Direcciones y descubrimiento

- Las conexiones se establecen por **ID de par**. Las direcciones son indicaciones reemplazables
  de dónde es alcanzable un par en este momento. Un par puede tener varias direcciones (IPv4,
  IPv6, LAN, relay).
- Las direcciones son **multiaddrs**: en forma binaria en el protocolo, como texto en la
  configuración y en los registros.

  ```
  /ip4/203.0.113.7/tcp/4239
  /ip6/2001:db8::7/udp/4239/quic-v1
  /dns/relay.example.net/tcp/443/tls/ws
  ```

- **Subconjunto de Multiaddr** (normativo): en binario, una multiaddr es una secuencia de partes
  formadas por `varint(Code)` y un valor; un valor sin longitud fija va precedido de
  `varint(Länge)`. Un varint es un LEB128 sin signo, con codificación mínima y de 9 bytes como
  máximo. Una multiaddr tiene al menos una parte y como máximo 512 bytes. Los códigos y nombres
  desconocidos DEBEN rechazarse, al igual que cualquier desviación de las reglas siguientes,
  tanto en la forma binaria como en la textual:

  | Nombre | Código | Valor binario | Valor en texto |
  |---|---|---|---|
  | `ip4` | `0x04` | 4 bytes | decimal `a.b.c.d`, sin ceros a la izquierda |
  | `tcp` | `0x06` | 2 bytes, big endian | 0–65535, decimal, sin ceros a la izquierda ni signo |
  | `ip6` | `0x29` | 16 bytes | IPv6 sin zona (`%…`) |
  | `dns`, `dns4`, `dns6` | `0x35`, `0x36`, `0x37` | longitud + nombre | nombre DNS según LDH: etiquetas de 1–63 caracteres formadas por letras, dígitos y `-`, este último no al principio ni al final de una etiqueta; 253 caracteres en total como máximo, sin punto final |
  | `unix` | `0x0190` | longitud + ruta (UTF-8, comienza con `/`, al menos 2 bytes, sin NUL) | el resto del texto a partir de `/`; solo como última parte |
  | `alg-relay` | `0x300003` | longitud + ID de par (válido según la sección 1) | forma textual del ID de par |
  | `tls` | `0x01c0` | sin valor | sin valor; solo justo antes de `ws` (desde 0.87) |
  | `ws` | `0x01dd` | sin valor | sin valor (3.1, desde 0.87) |
  | `http-path` | `0x01e1` | longitud + ruta: 1–256 bytes de `A–Z a–z 0–9 - . _ ~ /`, sin `/` al principio ni al final, sin `//`, sin segmentos `.` ni `..` | la misma ruta, con cada `/` como `%2F` (al leer también se acepta `%2f`; ningún otro `%`); solo justo después de `ws` (desde 0.87) |

  - **Forma textual canónica**: texto → bytes → texto produce siempre la misma forma. `ip6` se
    escribe según la RFC 5952: en minúsculas, sin ceros a la izquierda, con la secuencia más
    larga de al menos dos grupos a cero (en caso de empate, la primera) como `::`; las
    IPv4-mapped como `::ffff:a.b.c.d`, y en los demás casos sin IPv4 incrustada (`::1.2.3.4`
    pasa a ser `::102:304`). Al leer se aceptan también mayúsculas, ceros escritos por completo
    e IPv4 incrustada (sin ceros a la izquierda). Lo que se firma y se compara es siempre la
    forma binaria.
    `/wss` se lee como forma abreviada de `/tls/ws` y se escribe siempre como `/tls/ws`;
    el código `wss` (`0x01de`) es desconocido en binario (desde 0.87).
  - **Orden de `tls`, `ws`, `http-path`** (desde 0.87): `tls` solo justo antes de `ws`,
    `http-path` solo justo después de `ws`, `ws` solo justo después de `tcp` o `tls`, cada uno
    como máximo una vez. Las infracciones son inválidas, tanto en la forma binaria como en la
    textual.
  - Son **marcables** `<ip4|ip6|dns|dns4|dns6>/tcp/<port>`, `/unix/<pfad>`
    (transporte local, 11.1), WebSocket `<ip4|ip6|dns|dns4|dns6>/tcp/<port>/ws` o bien
    `…/tcp/<port>/tls/ws`, cada una opcionalmente con `/http-path/<pfad>` (3.1, desde 0.87), y
    las direcciones de relay: cualquiera de estas formas TCP o WebSocket seguida de
    `/alg-relay/<peer-id>` (13.3, desde 0.74; sobre WebSocket desde 0.87). `dns4` y `dns6`
    resuelven solo IPv4 o solo IPv6, respectivamente. Las demás formas son legibles, pero se
    omiten al marcar. Un navegador marca únicamente las formas WebSocket (3.1).
  - **Varias direcciones** (Happy Eyeballs, como en la RFC 8305): un iniciador prueba las
    direcciones marcables en su orden, y las direcciones de relay solo después de todas las
    directas. El intento i comienza 250 ms después del intento
    i−1, o de inmediato si todos los intentos en curso han fracasado. Gana el
    primer handshake completo con HELLO. Una dirección en la que responde otro par
    es un fallo (Noise IK comprueba la clave estática). Los demás
    intentos DEBERÍAN cancelarse; una conexión que aun así llegue a establecerse
    después DEBE cerrarse. Excepción (desde 0.108): si gana un camino a través de un relay,
    los intentos directos ya iniciados PUEDEN continuar hasta su plazo de handshake.
    Si uno tiene éxito, pasa a ser el preferido según 5.2 y la conexión a través del relay se
    desmantela (13.1). El gestor de conexiones ordena antes las direcciones de sus fuentes y
    da a los caminos directos más ventaja sobre los que pasan por un relay (13.1).
  - Las implementaciones no necesitan para ello una biblioteca de Multiaddr. Los códigos
    proceden de la tabla multicodec (`alg-relay` del área de uso privado); `unix`
    es compatible con `go-multiaddr`. Los vectores están en `vectors/multiaddr.json`.

- **Registro de direcciones**: cada par publica sus direcciones firmadas.

  ```
  address-record = COSE_Sign1 (untagged) = [protected, {}, payload, signature]
  protected    = bstr .cbor {1: -8}                       ; alg: EdDSA
  payload      = bstr .cbor [peer-id, seq: uint, [* multiaddr-bytes], ttl: uint, ? static-ek]
  external_aad = "alligator/2 addr"                  ; no se transmite
  signature    = Ed25519(clave de peer-id, Sig_structure)   ; RFC 9052 §4.4
  ```

  - Un receptor DEBE verificar la firma con la clave de `peer-id` (regla para las
    firmas Ed25519 en 1) y aceptar un registro únicamente si `seq` es mayor que la del
    registro almacenado.
  - **Solo Ed25519, también en el perfil `pq`**: un registro falsificado solo puede desviar hacia
    una dirección falsa (DoS). Allí falla el handshake, porque al falsificador le falta la clave
    ML-KEM privada del par (4.1). Una firma con ML-DSA-65 necesitaría, junto con la clave
    pública, algo más de 5 KB y no cabe en una entrada pkarr (1000 bytes). Véase 9.6.
  - **Forma estricta** (DEBE, de lo contrario todo el registro es inválido): sin la etiqueta 18;
    protected exactamente `a1 01 27`; unprotected vacío; firma de 64 bytes; registro y payload
    codificados de forma determinista (idénticos byte a byte al volver a codificarlos; un número
    expresado en coma flotante es inválido); payload con 4 o 5 elementos; `peer-id` válido según
    1; cada dirección una multiaddr válida según el subconjunto anterior; `static-ek` solo en el
    perfil `pq`.
  - `seq` es el tiempo Unix de creación en milisegundos, como máximo 2^53−1. Esto
    sobrevive a reinicios sin un contador almacenado. Un nodo toma
    `seq = max(jetzt, letzte eigene seq + 1)`, para que un reloj retrasado no haga
    quedar obsoletos sus registros. `ttl` se expresa en segundos, de 1 a 604 800 (7 días). El
    registro es válido hasta `seq + ttl·1000` (ms) inclusive; después, y también si `seq` está
    más de 5 min (300 000 ms) en el futuro, DEBE descartarse.
  - Un registro tiene como máximo 16 direcciones y, sin `static-ek`, ocupa como máximo 1 KB:
    su longitud, restando 1187 bytes si incluye `static-ek` (el `static-ek` como `bstr`), es
    de 1024 como máximo. Los registros más grandes DEBEN descartarse.
  - **Almacén**: por cada ID de par, el registro válido con la `seq` más alta. Resultados al
    incorporarlo: `ok`, `known` (exactamente este registro ya está almacenado), `old` (`seq` no
    es mayor; con igual `seq` permanece el primero), `expired`, `future`, `invalid`.
    Los registros caducados se eliminan al leer. Si el almacén está lleno (DEBERÍA tener como
    máximo 10 000 entradas), se desaloja la entrada que caduca antes y, en caso de empate, la
    que tenga el ID de par menor.
  - Un registro puede contener cualquier multiaddr válida. El filtrado se hace al publicar
    (véase más abajo: las direcciones LAN solo por mDNS) y al marcar direcciones ajenas.
  - En el perfil `pq`, el registro PUEDE contener la clave ML-KEM estática (`static-ek`,
    1184 bytes). En ese caso, en el primer contacto no hace falta obtener la clave
    (sección 4.1). El receptor DEBE verificarla contra el hash del ID de par.
  - Los registros distribuidos mediante `$lookup` o pkarr contienen únicamente direcciones del
    ámbito `public` (tabla siguiente, incluidas las direcciones de relay). Las direcciones LAN
    (RFC 1918, ULA de IPv6, link-local) se anuncian solo por mDNS. Así un registro no revela
    nada sobre las redes internas.
  - El `external_aad` separa estas firmas de otras firmas de la misma
    clave (revocaciones, bloques Biscuit).
- **Ámbitos de direcciones** (normativo, vectores `vectors/lookup.json`, 34 casos). Lo decisivo
  es la primera parte de la multiaddr; una IPv4-mapped (`::ffff:a.b.c.d`) cuenta como la
  dirección IPv4:

  | Ámbito | Direcciones |
  |---|---|
  | `unspecified` | `0.0.0.0/8`, `::` |
  | `loopback` | `127.0.0.0/8`, `::1`, `localhost` y `*.localhost` (RFC 6761) |
  | `multicast` | a partir de `224.0.0.0` (multicast, `240.0.0.0/4`, broadcast), `ff00::/8` |
  | `lan` | `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`, `local` y `*.local` |
  | `local` | `unix` |
  | `public` | todo lo demás, incluidas `alg-relay`, `100.64.0.0/10` (CGNAT) y `fec0::/10` |

- **Registro propio**: sus direcciones están en `announce` (11.4); sin `announce` son
  las direcciones públicas de `listen`. Un nodo detrás de NAT o en `0.0.0.0` indica
  `announce`. `seq = max(jetzt, letzte eigene seq + 1)`, `ttl` DEBERÍA ser 3600 s. El nodo
  vuelve a crear el registro cuando cambian las direcciones y cuando han transcurrido ¾ del
  `ttl`, y lo guarda también en su propio almacén. Por defecto, `static-ek` no se
  incluye en él (1187 bytes más por respuesta; la clave llega en el primer contacto, 4.1).
- **Marcado de direcciones ajenas**: las direcciones de registros que un nodo haya obtenido
  mediante `$lookup` o pkarr DEBEN descartarse si pertenecen a los ámbitos `loopback`,
  `unspecified`, `multicast` o `local` (`unix` apunta siempre a la propia
  máquina). De lo contrario, un atacante podría dirigir a los nodos hacia sus propios servicios
  locales. Los intentos de conexión por IP de destino DEBERÍAN limitarse (sección 9.2).
- **Ticket** (para compartir, p. ej., para bootstrap, configuración o códigos QR):
  `"alg1" ‖ base32(CBOR [peer-id, [0*16 multiaddr-bytes], ? static-ek])`.
  - base32 como en el ID de par (RFC 4648, sin padding, bits de relleno a cero); se genera
    en minúsculas y al leer no se distingue entre mayúsculas y minúsculas. El espacio en blanco
    antes y después del ticket se ignora; el espacio en blanco en su interior lo invalida.
  - **Forma estricta** (DEBE, de lo contrario el ticket es inválido): CBOR determinista
    (idéntico byte a byte al volver a codificarlo), array de 2 o 3 elementos, `peer-id` válido
    según 1, como máximo 16 direcciones y cada una una multiaddr válida según el subconjunto
    anterior, `static-ek` solo en el perfil `pq` y coincidente con el ID de par. Sin `static-ek`,
    los bytes CBOR ocupan como máximo 1024 bytes (con `static-ek`, restando 1187, como en el
    registro).
  - Tamaño (semilla 1, una dirección IPv4 y una DNS): `classic` 115 caracteres, `pq` 169,
    `pq` con `static-ek` 2 068; solo el ID de par, 65 o 120.
  - **Código QR**: el ticket DEBERÍA codificarse en mayúsculas en modo alfanumérico
    (`ALG1`, A–Z, 2–7; 5,5 en lugar de 8 bits por carácter) y sin `static-ek`. Entonces basta
    la versión 5 o 7 (corrección de errores M); con `static-ek` sería la versión 31. El
    receptor obtiene la clave en el primer contacto (5).
  - Si un par puede encontrarse mediante el descubrimiento, basta con el ID de par.
- **Invitación** (desde 0.81, PLANUNG 68, EL5–EL8, EL14): un ticket sin `static-ek` más un
  código de un solo uso, un plazo y flags, para transmitirlo como código QR o enlace:
  `"ali1" ‖ base32(CBOR [[peer-id, [0*16 multiaddr-bytes]], code, expires, flags, ? net])`.
  - base32, mayúsculas y minúsculas y espacio en blanco como en el ticket. El prefijo `ali1`
    indica que contiene un secreto; un lector de tickets rechaza `ali1`, y un lector de
    invitaciones, `alg1`.
  - **Forma estricta** (DEBE): CBOR determinista, array de 4 o 5 elementos; el
    primero es el ticket como array formado exactamente por `peer-id` y como máximo 16
    direcciones (según las reglas del ticket, sin `static-ek`: el ID de par ya vincula la clave,
    4.1); `code` exactamente 16 bytes; `expires` (tiempo Unix en segundos) y `flags` enteros de
    hasta 2^53 − 1; `net` (el `appKey`) de 1 a 256 bytes en UTF-8; como máximo 1024 bytes de
    CBOR. El perfil se deduce de la longitud del ID de par. El plazo solo lo comprueba quien
    canjea la invitación.
  - `flags`: bit 0 `confirm`, bit 1 `mutual`, bit 2 `device`; los bits desconocidos se
    ignoran y se conservan al volver a codificar.
  - **Tamaño**: las herramientas y bibliotecas DEBEN generar invitaciones de 300 caracteres como
    máximo (QR versión 10, corrección de errores M, modo alfanumérico). Las direcciones se
    incorporan en el orden de las candidatas mientras quepan; una demasiado larga se
    omite. Si la invitación no cabe ni siquiera sin direcciones (p. ej., a causa de `net`),
    es un error, no un recorte. Semilla 1: `classic` solo con el ID de par 104 caracteres, con
    relay 182; `pq` solo con el ID de par 158, con IPv4 172, con relay (relay en el perfil `pq`)
    291.
  - **Enlace**: una aplicación antepone su propio prefijo (`meinchat://invite/ali1…`);
    el comando y la aplicación usan `alligator://invite/ali1…`. En una URL `http(s)`, la
    invitación va solo en el fragmento tras `#`, nunca en la ruta ni en la consulta (estas se
    enviarían al servidor). Al leer: si el texto contiene `://`, vale la parte posterior a `#`;
    en caso contrario, la posterior a la última `/`; una URL `http(s)` sin `#` es inválida. El
    texto solo siempre funciona.
  - **Código**: 16 bytes del CSPRNG. El invitador almacena únicamente
    `code-hash = BLAKE2s-256(key = code, "alligator/2 invite")`; `id` = sus primeros 8 bytes
    como 16 caracteres hexadecimales (listas, registro de auditoría).
  - **Número de comparación**: `sas = uint32be(BLAKE2s-256(key = code, "alligator/2 invite sas"
    ‖ peer-id-A ‖ peer-id-B)[0..4]) mod 1 000 000`, siendo A el invitador y B quien
    canjea, mostrado como seis cifras en dos grupos (`012 345`).
  - Vectores: `vectors/invite.json`.
- **Invitaciones en el lado del invitador** (desde 0.83, PLANUNG 68, EL2, EL4, EL5, EL13, EL18):
  - Solo con `invite` en `node.json` (11.4). En ese caso el nodo tiene un
    **root de invitación** propio: semilla en `invites/root.seed` junto a `node.json`
    (64 caracteres hexadecimales, `0600`, creada en el primer arranque con `invite`, nunca
    sobrescrita), y a partir de ella el root como en 8.1. No es la clave propia del nodo. El
    nodo confía en él implícitamente, pero solo como root con el ámbito
    `{"prefixes": [], "groups": invite.groups}`, es decir, solo sobre estos grupos (8.12,
    desde 0.96; antes, 8.5 de 0.82); no figura en `roots` ni en `admin.roots.ls`, y el nodo
    acepta sus revocaciones como las de cualquier root (8.8). Otros nodos lo registran con
    `admin.invites.root` y `admin.roots.add`. Sin `invite`, el nodo no carga el archivo, pero
    este permanece.
  - **Creación** (`admin.invites.create`, 11.1): el nodo verifica las entradas, genera
    el código, crea el registro de datos y devuelve el texto; después, el código ya no puede
    recuperarse. Direcciones: con alcanzabilidad `private` o `unknown` (13.2), primero los
    relays con una reserva mantenida (13.3), después las direcciones del registro propio y
    después las direcciones de escucha vinculadas, excepto `0.0.0.0` y `::` (desde 0.107; de
    lo contrario, un nodo en la LAN o en 127.0.0.1 sin `announce` no tendría ninguna), sin
    duplicados, tantas como quepan en 300 caracteres. `device` activa también `mutual`; con
    `net` o `device` se incluye el `appKey`.
  - **Registro de datos** `invites/<id>` (`invite-record`, Anexo C): `code-hash`, grupos,
    usos restantes, `expires`, `valid-s`, `flags`, `anywhere`, momento de creación,
    nota y `net` (cada uno `null` si está vacío) y los canjes; **nunca el código**.
    CBOR determinista, escrito mediante un archivo temporal y un cambio de nombre. Al
    leer rige la forma estricta (idéntico byte a byte al volver a codificarlo, tipos y
    longitudes como en el Anexo C) y el nombre DEBE ser el `id` del `code-hash`; cualquier otro
    registro de datos se ignora. Si la invitación ha caducado o se ha agotado y ningún token de
    un canje sigue siendo válido, el nodo borra el registro de datos (a más tardar en
    `admin.invites.ls`).
  - **Token** de un canje (del root de invitación): bloque authority en este
    orden: `holder(hex:B);`, por cada grupo `group("g");`,
    `check if time($t), $t < jetzt + valid-s;` y, sin `anywhere`,
    `check if node(hex:A);` con el ID de par del invitador. Tras la emisión, la
    comprobación previa (8.2) y, en el perfil `pq`, el sello (8.11). El nodo firma él mismo las
    revocaciones con el root de invitación (8.8, en el perfil `pq` ambas firmas).
  - **Canje** (desde 0.84, PLANUNG EL9–EL12, IE1–IE6): B se conecta con A (como en D4,
    en el perfil `pq` con obtención de la clave estática en el primer contacto, 4.1) y llama a
    `$invite [code]` (7.1), incluso antes de la admisión. A comprueba en este orden:
    argumentos (`400`), limitadores de frecuencia (9.2, `429`), búsqueda del `code-hash` y
    comparación en tiempo constante, plazo, usos, confirmación. Todo rechazo es `ERROR 403` con
    el texto `invite`; el motivo solo lo indica el registro de auditoría (9.3). Con una
    invitación con `confirm`, A espera la confirmación (véase más abajo). Después A emite el
    token, descuenta un uso, anota el canje (ID de par, hora, número de comparación,
    `until`, token) en el registro de datos y responde `[root-id, token-result]`. Dos
    canjes simultáneos de la misma invitación se excluyen mutuamente. Si el mismo
    ID de par vuelve a llamar mientras su canje figura en el registro de datos y no ha caducado,
    recibe de nuevo su último token sin consumir un nuevo uso, incluso después del plazo o del
    último uso (conexión interrumpida). El token nuevo se considera presentado de inmediato
    (8.7): A lo guarda en su almacén y B queda admitido. Mientras se ejecuta `$invite`, el
    plazo de admisión queda en suspenso (8.10). El código nunca va en el HELLO.
  - **Aceptación** en B (desde 0.84, PLANUNG EL16, IE7–IE9; `acceptInvite` /
    `AcceptInvite` / `accept_invite`, `admin.invites.accept`): leer el texto, comparar `net`
    con el `appKey` propio, marcar a A, `$invite`, y después B verifica el token por sí mismo:
    comprobación previa (8.2), firma Ed25519 con la clave del ID de root, en el perfil `pq`
    `root-pq-key` contra el hash del ID de root y el sello, `holder` = ID de par propio.
    B lo guarda en `held/` con el archivo complementario `held/<token-ref>.root` (11.4). El
    authorizer de B no aprende el root de invitación: el token no permite nada en B.
    El resultado indica el número de comparación y si A recibió un contratoken (desde 0.85).
  - **Confirmación** (desde 0.85, PLANUNG EL14, IC2–IC5): con el bit `confirm`, A espera,
    tras comprobar el plazo, los usos y `back`, a una persona, como máximo 110 s (es decir,
    dentro del plazo suspendido, 8.10). El canje pendiente lo muestran
    `admin.invites.pending` y el hook de la biblioteca (`onInvite` / `OnInvite` /
    `on_invite`) con la nota, el ID de par de B, los grupos y el número de comparación; B
    muestra el mismo número. Rige la primera decisión (hook o `admin.invites.confirm`). Un no,
    la falta de respuesta o el fin de la conexión: `ERROR 403` `invite`, auditoría
    `declined <id>`, sin consumir ningún uso. Tras el sí, A vuelve a leer el registro de datos
    y comprueba otra vez el plazo y los usos. El mismo ID de par de nuevo no necesita
    confirmación.
  - **Contrainvitación** (desde 0.85, PLANUNG EL15, IC1, IC6, IC7): si la invitación tiene el
    bit `mutual` y B indica `back-groups` (de 1 a 4 grupos de su propio
    `invite.groups`), B emite con su root de invitación un token para A (estos
    grupos, `node` = B, 90 días), lo guarda en un registro de datos propio en `invites/` (bit
    `mutual`, sin usos, código nunca mostrado) y lo envía junto con la llamada como
    `back = [root-id, token-result]`. A lo verifica como `admin.tokens.put` con ID de root
    (holder = A; errores `ERROR 400` `back rejected: <grund>`, sin consumir un uso) y, tras la
    emisión, lo guarda en `held/` con `.root`. Sin el bit, A ignora `back`, y B no envía
    ninguno. Si el canje fracasa, B revoca de inmediato un contratoken recién emitido;
    tras el éxito, B lo incorpora para A en el authorizer y el almacén, A queda admitido de
    inmediato en la conexión y puede llamar a los grupos en B.
  - **Revocación** de un canje (desde 0.84, `admin.invites.revoke`, PLANUNG EL18, IE10):
    por cada token, una entrada con el root de invitación (`seq` posterior a la más alta
    conocida, `until` del canje), de inmediato en el almacén y el authorizer, también para las
    conexiones abiertas; después, el canje se elimina del registro de datos.
  - **Renovación** (desde 0.86, PLANUNG EL17, IR1–IR6): `node.invite.renew [? token-ref]`
    (ID 66, kind 0) solo existe en un nodo con `invite`; todo par admitido puede
    llamarlo sin un derecho propio (como `node.nat.*`, 13.2). A busca un canje del
    llamante que aún no haya caducado (con `token-ref`, el de ese token; si no,
    el que toca renovar y termina primero), y solo renueva si queda como máximo un tercio de
    `valid-s`: `(until − jetzt) · 3 ≤ valid-s`. En caso contrario, `ERROR 403` `no
    redemption` (también para tokens de otros roots, tras la revocación y la supresión) o `not
    due`; con otros argumentos, `ERROR 400` `[? token-ref]`. El token nuevo tiene los mismos
    grupos y checks y el plazo ahora + `valid-s`; el canje conserva el token anterior
    y el nuevo (los más antiguos ya han caducado) y el nuevo `until`, de modo que una
    revocación afecte a ambos. Se considera presentado de inmediato (8.7), auditoría `invite`
    `renew <id>`, resultado `[root-id, token-result]`.
  - **Renovación en B** (desde 0.86, PLANUNG EL17, IR5, IR6): al aceptar, B anota en
    `held/<token-ref>.from` (11.4) de quién y cuándo recibió el token. Cada 10 minutos,
    B renueva cada token de este tipo cuyo tiempo restante sea como máximo un tercio del que
    tenía, si en ese momento hay una conexión abierta con el nodo que invitó (B no marca para
    ello), como máximo una vez por token y hora. B verifica el token nuevo como al aceptar,
    lo guarda con `.root` y `.from` y elimina el antiguo. A mano:
    `renewInvites` / `RenewInvites` / `renew_invites`.
  - **Dispositivos propios** (desde 0.94, PLANUNG EL23, IG1–IG4): cada dispositivo conserva su
    propio root de invitación. Una invitación con el bit `device` (activa `mutual`, `net`
    y `anywhere`) requiere `back` (si no, `ERROR 400` `device needs back`); B necesita
    `invite` él mismo y envía siempre un contratoken con todos sus `invite.groups` propios,
    sin `check if node`, de 90 días. Tras el éxito, cada uno inscribe en `roots` el ID de root
    del otro con sus propios `invite.groups` como ámbito (como `admin.roots.add`,
    11.1) y anota el otro dispositivo en `invites/devices` (11.4). `$invite` y
    `node.invite.renew` añaden `devices`, los ID de par de los demás dispositivos propios no
    perdidos (solo si los hay); B los escribe en `held/<ref>.from`.
    En cuanto hay dispositivos propios, `anywhere` es el valor predeterminado de las
    invitaciones nuevas.
  - **Renovación en otro dispositivo** (desde 0.94, PLANUNG EL24, IG5, IG11): si el
    llamante no tiene ningún canje en L pero indica `token-ref`, L renueva un token presentado
    del root de un dispositivo propio no perdido, si queda como máximo un tercio del
    plazo más largo (90 días), con **su** root: los grupos del token,
    en la medida en que estén en `invite.groups` de L, `anywhere`, 90 días, en un registro de
    datos propio. B pregunta primero al nodo que invitó y luego a los demás dispositivos de
    `.from`, a cada uno por una conexión abierta; otro dispositivo responde con su ID de root.
  - **Revocación conjunta** (desde 0.94, PLANUNG EL24, IG6, IG10): tras
    `admin.invites.revoke`, cada dispositivo propio no perdido recibe
    `node.devices.revoke [peer-id]` (ID 75) por cada par revocado que no sea un dispositivo
    propio; este revoca todos los canjes de ese par (el resultado es el número de
    entradas). Solo pueden llamarlo los dispositivos propios no perdidos; en caso
    contrario, `ERROR 403` `not an own device`. Los avisos van solo por conexiones abiertas (el
    nodo no marca para ello): de inmediato, en cada nueva conexión y cada 10 minutos, como
    máximo 10 s cada vez; el éxito o un `4xx` distinto de `429` los da por terminados; si no,
    permanecen en `invites/devices`. A mano: `syncInvites` / `SyncInvites` / `sync_invites`.
  - **Dispositivo perdido** (desde 0.94, PLANUNG EL25, IG7, IG8): `admin.invites.lost [peer-id]`
    (ID 78) en otro dispositivo lo marca como perdido, retira su root de
    `roots` y los tokens propios de ese root de `held/`, revoca todos los canjes del
    dispositivo y lo comunica a los demás dispositivos con `node.devices.lost [peer-id]` (ID 76;
    allí se hace lo mismo sin reenviar el aviso) y a cada contacto propio con
    `node.invite.gone [peer-id]` (ID 77). Un contacto acepta el aviso solo si un
    grupo de `.from` (nodo que invitó con `devices`, sin `lost`) contiene al llamante y al
    objetivo; en caso contrario, `ERROR 403` `not a device of your inviting node`; entonces
    revoca sus canjes del objetivo (su contratoken) y lo anota en `.from` como `lost`.
    Después, un dispositivo perdido ya no puede comunicar nada. Límite: un dispositivo conoce
    únicamente sus propios contactos.
  - Vectores: `records` e `invalid_records` en `vectors/invite.json`.
- **Clave de red** para el descubrimiento oculto: `k_net = BLAKE2s-256(key =
  "alligator/2 net", UTF-8(appKey))`. Solo protege mientras el `appKey` se mantenga en secreto.
- El **descubrimiento** tiene cuatro fuentes. El gestor de conexiones las consulta a la vez
  (13.1); los números no indican ningún orden de prioridad:
  1. la libreta de direcciones local (caché de los registros de direcciones),
  2. mDNS en la LAN (solo con `mdns`, desactivado por defecto, 11.4; vectores `vectors/mdns.json`). En lugar del ID de par se usa en todas
     partes un **ID oculto** que cambia a diario:
     `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(Tag)))` con
     `Tag = floor(Unix-Zeit / 86400)` (26 caracteres, en minúsculas). Los extraños sin el
     `appKey` solo ven valores aleatorios.
     - **Consulta**: quien busca a `P` envía desde cualquier puerto UDP a
       `224.0.0.251:5353` un mensaje con ID aleatorio y tres preguntas por
       `<bid>._alligator._tcp.local`, tipo SRV, clase IN con el bit QU: el `bid` de hoy,
       el de ayer y el de mañana (en este orden). Si no hay respuesta, las repite al cabo de 1 s
       y desiste tras 3 s.
     - **Respuesta**: un nodo responde únicamente a una pregunta por su `bid` de hoy
       (tipo SRV o ANY, clase IN; no a respuestas, opcodes ≠ 0 ni `TC`), y lo hace
       por unicast a la IP y el puerto del remitente (como «legacy unicast», RFC 6762 6.7): el
       mismo ID, flags `0x8400`, la pregunta repetida, una entrada SRV con el puerto TCP y el
       destino `<bid>.local`, así como una entrada A/AAAA por cada dirección para él, TTL 10 s,
       sin compresión de nombres. No hay registros TXT ni PTR, ni nombres de máquina, ni
       anuncios no solicitados: quien no esté ya buscando el nodo no ve
       nada en la LAN. Un nodo DEBERÍA enviar como máximo 20 respuestas por segundo.
     - **Direcciones** en las respuestas y al leer: sin las no especificadas, las multicast ni
       las IPv6 link-local (sin zona no son marcables); loopback solo si la consulta o la
       respuesta llegó por loopback; sin duplicados, como máximo 16. Con `listen` en `0.0.0.0` o
       `::`, el nodo indica las direcciones de sus interfaces.
     - **Lectura**: mensajes de hasta 9000 bytes; compresión de nombres solo con punteros hacia
       delante en el mensaje; cualquier error de formato (truncado, bytes sobrantes al final,
       A/AAAA/SRV con longitud errónea, tipos de etiqueta 0x40/0x80) descarta el mensaje
       completo. Es válida una respuesta con el mismo ID, QR, opcode 0, RCODE 0 y un SRV para
       uno de los tres nombres; las direcciones proceden de los A/AAAA del destino del SRV.
     - **Preguntar con moderación** (desde 0.100): un nodo solo pregunta cuando necesita una
       conexión y no tiene ninguna abierta (13.1), nunca de forma preventiva ni en el nivel de
       metadatos 2. Si una búsqueda queda sin respuesta, no vuelve a preguntar por ese par
       durante 10 min; tras un cambio de red (13.1), vuelve a hacerlo de inmediato.
     - Después, quien busca marca las direcciones con el ID de par: Noise IK comprueba la
       clave, y una respuesta falsificada solo cuesta un intento. El registro de direcciones lo
       obtiene, si lo necesita, a través de la conexión (`$lookup`).
  3. pkarr (opcional, **desactivado por defecto**, 14.2; vectores `vectors/pkarr.json`): en
     pkarr, un par se encuentra por la clave pública Ed25519 de su ID de par codificada en
     z-base32 (52 caracteres, alfabeto `ybndrfg8ejkmcpqxot1uwisza345h769`, bits de relleno a
     cero).
     - **Paquete**: un mensaje DNS (ID 0, flags `0x8400`, sin compresión de nombres) con
       una entrada TXT `_alligator.<z32>`, clase IN, TTL 3600 s. Su contenido es el
       ticket **cifrado** sin `static-ek`, con las mismas direcciones que el registro
       propio (solo `public`, véase más arriba):
       `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, CBOR [peer-id, [* multiaddr]]))` con
       `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)` y un nonce aleatorio de 12 bytes,
       dividido en cadenas de caracteres de 255 bytes como máximo. El paquete tiene como máximo
       1000 bytes.
     - **Firma** como en BEP44: Ed25519 del par sobre
       `"3:seqi" ‖ t ‖ "e1:v" ‖ länge ‖ ":" ‖ paket` (números en decimal), `t` = tiempo Unix en
       microsegundos.
     - **Solo relays de operación propia** (decidido el 2026-12-21): un relay pertenece a la
       propia red, almacena él mismo las entradas y no las transmite a ningún otro servicio.
       Para la búsqueda mundial está prevista la DHT propia (fase 4d, A.2).
     - **Relay** (HTTP como en pkarr): `PUT /<z32>` con
       `signatur (64) ‖ uint64be(t) ‖ paket`, respuesta 2xx (409: más antiguo que el conocido);
       `GET /<z32>` devuelve la misma carga útil o 404. Los relays figuran en `pkarr` (11.4).
       Un nodo publica al arrancar y de nuevo tras ¾ del TTL.
     - **Lectura** en este orden; cualquier error descarta la entrada: tamaño
       (de 72 + 12 a 72 + 1000 bytes), firma, hora (como máximo 5 min en el futuro), DNS
       según las reglas anteriores, TXT `_alligator.<z32>` (clase exactamente IN, nombre sin
       distinguir mayúsculas y minúsculas), descifrado, ticket (válido, el mismo ID de par, sin
       `static-ek`). Las direcciones se filtran como las ajenas (véase arriba); el handshake
       Noise verifica después la clave, y una entrada antigua solo cuesta un intento.
     - Solo queda visible *que* esta clave publica y *cuándo* lo hace y, para
       el relay, las direcciones IP de quien publica y de quien busca. En el nivel de
       metadatos 2, pkarr está desactivado.
  4. el método `$lookup` en pares conectados, primero los relays (7.1, 13.1).

## 3. Framing de transporte

- **Flujos de bytes** (TCP, socket Unix, named pipe, flujo QUIC): cada mensaje Noise
  va precedido de una longitud de 2 bytes (uint16, big endian). Máx. 65535 bytes.
- **Transportes de mensajes** (WebSocket, WebTransport con framing de mensajes):
  un mensaje Noise por mensaje de transporte, sin prefijo de longitud.

### 3.1 WebSocket

Desde 0.87 (PLANUNG, sección «Transporte WebSocket», WS1–WS21). WebSocket (RFC 6455) es
el transporte para navegadores y para redes que solo dejan pasar HTTP(S). El handshake (4),
HELLO, los frames, la admisión y los límites son los mismos que sobre TCP; los nodos escuchan
y marcan, los navegadores solo marcan.

- **TLS solo donde es necesario**: Noise protege por sí solo la confidencialidad, la integridad
  y la identidad; `/ws` no tiene TLS (el enmascaramiento no es cifrado). `/tls/ws` envuelve
  Noise en TLS y es para estos casos: navegadores en páginas `https://` (contenido mixto; los
  destinos en loopback también funcionan con `/ws`), redes que solo dejan pasar TLS en el
  puerto 443, proxies que inspeccionan TLS y camuflaje (5.3). Noise se mantiene también ahí,
  porque TLS solo demuestra un nombre DNS, no el ID de par, y a menudo termina ya en el
  reverse proxy. Un nodo DEBERÍA ofrecer `/tls/ws` detrás de un reverse proxy que termine
  TLS y le reenvíe `/ws`.
- **URL**: `ws://` o `wss://`, host tomado de `ip4`, `ip6` (entre corchetes) o `dns*`,
  puerto siempre escrito, ruta `/` seguida de `http-path` (2), sin `http-path` `/`.
- **Upgrade** (servidor): exactamente una petición por conexión TCP: `GET`, `HTTP/1.1`, `Host`,
  `Upgrade: websocket`, `Connection` con `upgrade`, `Sec-WebSocket-Version: 13`,
  `Sec-WebSocket-Key` (16 bytes en Base64), sin cuerpo; cabecera de como máximo 8 KB y
  64 líneas. Respuesta `101` con `Sec-WebSocket-Accept`. En caso contrario, una respuesta
  corta sin indicio alguno de Alligator y después cerrar: ruta errónea o sin upgrade `404`,
  Origin rechazado `403`, en los demás casos `400`. Tras la respuesta, el servidor DEBERÍA
  seguir leyendo y descartando durante un máximo de 1 s antes de cerrar (de lo contrario, el
  cierre con bytes sin leer se convierte en un reset y la respuesta se pierde; desde 0.89).
  Sin keep-alive ni pipelining. Un listener con `http-path` acepta solo esa ruta, sin
  `http-path` cualquiera (los proxies a menudo reescriben las rutas).
- **Sin extensiones ni subprotocolo**: el cliente no ofrece
  `Sec-WebSocket-Extensions` ni `Sec-WebSocket-Protocol`; el servidor no elige ninguno e
  ignora los ofrecidos. La compresión no aporta nada sobre texto cifrado y cambiaría los
  tamaños (5.3).
- **Encapsulado**: un mensaje Noise (también los del handshake) por mensaje binario (opcode 2),
  de 1–65535 bytes, sin prefijo de longitud; se envía en un solo frame con FIN. También se
  reciben mensajes fragmentados (frames de continuación, con frames de control intercalados)
  de hasta 65535 bytes. Los frames del cliente van enmascarados con una clave aleatoria por
  frame, los del servidor no. Errores de conexión (5.1): mensaje de texto, mensaje vacío o
  demasiado grande, bits reservados activados, opcode desconocido, frame sin enmascarar hacia
  el servidor, frame enmascarado hacia el cliente.
- **Origin**: el servidor acepta siempre las peticiones sin `Origin` (clientes nativos), y las
  peticiones con `Origin` solo si figura en `ws.origins` (11.4; esquema, host y puerto exactos)
  o si allí figura `"*"`; en caso contrario, `403`. El Origin no es una protección de acceso (no
  hay cookies; deciden Noise y los tokens); impide que sitios web ajenos dirijan los
  navegadores de sus visitantes contra un nodo.
- **Tiempos y límites**: el upgrade cuenta dentro de la duración del handshake desde la
  aceptación TCP y dentro de los límites de 9.2. Un handshake fallido termina como sobre TCP
  (4): cerrar en silencio tras 0–1 s, sin frame de cierre.
- **Vitalidad** (4, nivel 1): TCP keepalive como en TCP, cuando la implementación tiene el
  socket, y ping de WebSocket: tras 30 s sin bytes recibidos, un lado envía un ping vacío;
  si en otros 30 s no llega nada, cierra. Los pings se responden con pong (se devuelve la
  carga útil, máximo 125 bytes); más de 10 pings por segundo son un error de conexión. El ping
  atraviesa los reverse proxies y mantiene sin vencer su plazo de inactividad. Los navegadores
  no pueden enviar pings; responden a los del nodo y, para sus propias llamadas, dependen de
  `$ping` (nivel 3). 0 bytes en el protocolo.
- **Cierre** (6.6): cerrar el sentido de envío = enviar un frame de cierre con código 1000;
  después solo se recibe hasta que llega el frame de cierre del lado remoto (plazo como en
  6.6), y luego se cierra TCP. A un frame de cierre recibido se responde con Close. Cierre
  brusco y errores: cerrar TCP sin frame de cierre.
- **Contrapresión** (6.5): como en TCP, las implementaciones nativas leen por adelantado solo
  unos pocos mensajes. Los navegadores no pueden detener la lectura; allí solo los créditos
  limitan la cantidad, y al enviar, el navegador espera mientras `bufferedAmount` supere los
  256 KB.
- **Detrás de proxies**: si la conexión TCP procede de una dirección de `ws.trustedProxies`
  (11.4), la última entrada de `Forwarded: for=` o `X-Forwarded-For` se toma como IP del
  cliente (límites 9.2, registro de auditoría 9.3, `admin.peers`); en caso contrario se
  ignoran ambas cabeceras. El puerto del cliente es entonces desconocido: `address` en
  `admin.peers` es solo la IP (desde
  0.91).
  Estas conexiones cuentan para los límites de 9.2 solo a partir de la cabecera de la
  petición, todas las demás a partir de la aceptación TCP (desde 0.89).
  `node.nat.observed` responde entonces `null` (13.2).
- **TLS al marcar**: los clientes nativos verifican el certificado contra el almacén de
  certificados del sistema (así valen también las CA corporativas), nombre tomado de `dns*`,
  ALPN `http/1.1`; la verificación no se puede desactivar (sin un certificado auténtico se
  aplica `/ws`). **TLS al escuchar** (PUEDE, `ws.tls` en 11.4): como mínimo TLS 1.2, ALPN solo
  `http/1.1`; el certificado y la clave se vuelven a cargar sin reinicio tras un cambio en los
  archivos, lo que se comprueba antes de cada handshake TLS; un par que (todavía) no se pueda
  cargar, por ejemplo porque solo se ha escrito uno de los dos archivos, deja vigente el
  anterior (desde 0.91). Un cambio es un contenido modificado, no una fecha de modificación
  modificada: las copias conservan la fecha de su origen, y la fecha avanza en pasos gruesos.
- **Proxy al marcar** (PUEDE): los clientes nativos marcan a través de un proxy HTTP con
  `CONNECT host:port`, para todas las formas TCP y WebSocket; qué proxy, lo indica `proxy`
  (11.4). Más en detalle (desde 0.92):
  - Con `proxy: null`, `HTTPS_PROXY` se aplica a TCP y `/tls/ws`, y `HTTP_PROXY` a `/ws`,
    cada una también en minúsculas (las mayúsculas tienen prioridad). El valor es
    `http://host[:port]` o `host[:port]`, sin puerto el 80; todo lo demás (`https://`,
    usuario, ruta) se considera ausencia de proxy.
  - `NO_PROXY` (también en minúsculas): entradas separadas por comas o espacios; `*` excluye
    todo; si no, una IP, un prefijo `a.b.c.d/n` o `ip6/n`, o un nombre
    (`example.com` también con sus subdominios, `.example.com` solo estos), cada uno
    opcionalmente con `:port`; no se distingue entre mayúsculas y minúsculas.
  - Loopback (`localhost`, `*.localhost`, 127.0.0.0/8, `::1`) nunca pasa por un proxy.
  - El cliente envía `CONNECT host:port HTTP/1.1` con `Host` igual al destino; el host figura
    como en la dirección, el cliente no resuelve por sí mismo un nombre. Una respuesta 2xx
    abre el túnel, dentro del cual siguen TLS, upgrade y Noise como en directo. Cualquier otra
    respuesta, o bytes después de la cabecera, son un error que indica el estado, sin más
    espera; todo cuenta dentro de los 10 s del handshake.
  - Sin autenticación ante el proxy. Se aplica a las conexiones del nodo (`node.dial`, relay)
    y del cliente de administración del comando y de la aplicación de escritorio (allí solo el
    entorno), no al hole punching ni a la conexión de retorno (13.2).
- **Navegador**: solo marca `/ws` y `/tls/ws` (también con `alg-relay`), desde una página
  `https://` marca `/ws` solo hacia loopback, y es siempre únicamente iniciador. Guarda solo su
  propia clave de par y tokens, nunca un archivo root, una clave root ni su frase de
  contraseña; los tokens los recibe de fuera (invitación, backend de la aplicación, a mano).
  La semilla está de forma predeterminada solo en memoria (identidad desechable); si una
  aplicación necesita una identidad recurrente, se guarda en IndexedDB, cifrada con una clave
  AES-GCM no exportable de WebCrypto.
  - Cierre desde el navegador (desde 0.93): los scripts no pueden cerrar TCP sin frame de
    cierre y solo pueden enviar los códigos 1000 y 3000–4999. Por eso, ante errores (mensaje
    de texto, mensaje vacío o demasiado grande), el navegador cierra con Close 1000 o sin
    código; el nodo trata cualquier frame de cierre como el fin del lado remoto.
  - Contrapresión al enviar (desde 0.93): si `bufferedAmount` supera los 256 KB, el navegador
    retiene los siguientes mensajes y los libera en cuanto se ha vaciado el búfer; el fin
    propio va detrás de los mensajes retenidos. La cantidad la limitan los créditos (6.5).
  - Distribución (desde 0.93): la biblioteca pasa a `.js` eliminando los tipos (A.1);
    la página carga los paquetes `@noble/*` mediante un import map.
- No soportado: WebSocket sobre HTTP/2 (RFC 8441) y HTTP/3 (RFC 9220).

## 4. Handshake (Noise IK)

```
Prologue : "alligator/2" ‖ 0x00 ‖ UTF-8(profile) ‖ 0x00 ‖ UTF-8(appKey)

  <- s                          (el iniciador conoce el ID de par del destino)
  ...
  -> e, es, s, ss   + HELLO_I   (1.er mensaje)
  <- e, ee, se      + HELLO_R   (2.º mensaje)
```

- El `appKey` separa unas redes de otras. Un `appKey` erróneo o un perfil distinto
  hacen fallar ya el primer mensaje.
- Tras 1 round trip, ambos lados están autenticados y hay forward secrecy.
- En el perfil `classic`:
  - `HELLO_I = [features, peer-id, manifest-hash, ? [* token-ref], ? pad]`
  - `HELLO_R = [features, manifest-hash, ? [* token-ref], ? pad]`
- En el perfil `pq` se añaden datos ML-KEM (sección 4.1).
- `features` es un campo de bits (uint) para extensiones dentro de v2. Los bits desconocidos
  DEBEN ignorarse. Una extensión solo se aplica si ambos lados activan su bit.
  **Excepción: los bits 0–1** son el nivel de metadatos solicitado (0–2, sección 5.3). El
  valor 3 no es válido (el handshake falla). Cada lado aplica como mínimo el máximo entre su
  propio nivel y el solicitado. `HELLO_R` lleva el nivel **aplicado**; si el responder indica
  un nivel inferior al que desea el iniciador, es un error de conexión (5.1). Si un nodo no
  soporta el nivel solicitado, el handshake falla; hasta que el nivel 2 esté implementado, un
  nodo NO DEBERÍA ofrecerlo. Los bits van cifrados y no cuestan ningún byte adicional. No hay
  más bits definidos. La propia versión del protocolo está en el prólogo: una versión
  distinta falla ya en el 1.er mensaje.
- **Tamaño fijo a partir del nivel de metadatos 1**: la lista de `token-ref`s es entonces
  obligatoria, y al final va `pad` (bstr). Su longitud se elige de modo que la carga útil
  codificada tenga exactamente el mismo tamaño que con 8 `token-ref`s y un `pad` vacío. Esto
  se puede lograr exactamente para cualquier número de tokens (0–8). Así, el número de tokens
  deja de ser visible. `pad` consta de bytes cero; el receptor ignora su contenido y su
  longitud exacta, pero a partir del nivel 1 exige la lista y `pad`. La lista y `pad` se
  distinguen por el tipo (array y bstr, respectivamente), por lo que en el nivel 0 también
  puede aparecer `pad` solo. Por tanto, un HELLO no es unívoco: dos secuencias de bytes
  distintas pueden transportar el mismo contenido. Esto es inocuo, porque el HELLO va cifrado
  y en ningún sitio se calcula su hash. Todos los campos anteriores a `pad` DEBEN ser
  canónicos (5.4, W6), y el propio `pad`, como bstr.
- El responder DEBE comprobar que `peer-id` es válido (sección 1) y que
  `toMontgomery(key)` corresponde a la clave estática Noise `rs` del iniciador.
  En caso contrario, aborta la conexión. Mediante IK, el iniciador está implícitamente ligado
  al ID de par esperado.
- Si una operación DH (`ee`, `es`, `se`, `ss`) da todo ceros, la conexión DEBE
  abortarse.
- **Fallo uniforme**: si un handshake falla en el responder, sea cual sea la
  causa (`appKey` erróneo, perfil erróneo, ID de par erróneo, clave no válida,
  límite alcanzado), este DEBE cerrar la conexión sin respuesta, tras una espera
  aleatoria de entre 0 y 1 s. Así, nadie sin el `appKey` puede probar qué ID de par
  hay detrás de una dirección, y las causas no se pueden distinguir.
- La carga útil del 1.er mensaje está cifrada solo contra la clave estática del responder
  (no tiene forward secrecy) y puede enviarse repetidamente
  (replay). Por eso contiene únicamente datos públicos. Un replay no le sirve de nada a un
  atacante, porque sin la clave privada no puede descifrar la respuesta.
- A causa de estos replays, el responder no sabe hasta el **primer mensaje de transporte
  válido del iniciador** que este está realmente activo (Noise:
  propiedad de destino 4 para el mensaje 2, 5 solo después). Hasta entonces, el responder
  NO DEBERÍA enviar `CALL`s ni `NOTIFY`s propios; una llamada de la aplicación DEBERÍA
  esperar hasta entonces en lugar de fallar. Esto no cuesta prácticamente nada, porque el
  responder, de todos modos, solo obtiene los tokens con el primer `CALL` del iniciador.

Tamaño en el perfil `classic` sin tokens: mensaje 1 = 32 + 48 + 55 + 16 = **151 bytes**,
mensaje 2 = 32 + 19 + 16 = **67 bytes**, junto con los prefijos de longitud **222 bytes**.
El primer `token-ref` cuesta 18 bytes adicionales (cabecera de array + 17 bytes), cada uno de
los siguientes 17 bytes. A partir del nivel de metadatos 1, cada mensaje es 138 bytes mayor
(cabecera de array, espacio para 8 `token-ref`s y `pad` vacío: 1 + 136 + 1 bytes): HELLO_I =
193 bytes, HELLO_R = 157 bytes, en total **498 bytes**, con independencia del número de
tokens. (En el perfil `pq` la lista está siempre presente; allí son 137 bytes por mensaje,
4.1.)

Está previsto un **fallback XX** (ID de par del destino desconocido) para una versión posterior.

### 4.1 Perfil `pq`: confidencialidad y autenticación híbridas con ML-KEM-768

En el perfil `pq` se ejecuta el mismo handshake Noise IK. Además, ambos lados realizan en las
cargas útiles HELLO **tres** intercambios de claves con ML-KEM-768 (FIPS 203): uno
efímero para la forward secrecy y uno hacia la clave estática de cada lado
(sección 1) para la autenticación.

```
HELLO_I = [features, peer-id, manifest-hash, [* token-ref],
           kem-ek,              ; clave efímera del iniciador, 1184 bytes
           kem-ct-r / null,     ; encaps a la clave estática del responder, 1088 bytes
           static-ek-i / null,  ; clave estática del iniciador, 1184 bytes, solo si hace falta
           ? pad]               ; a partir del nivel de metadatos 1 (sección 4)
HELLO_R = [features, manifest-hash, [* token-ref],
           kem-ct,              ; respuesta a kem-ek, 1088 bytes
           kem-ct-i / null,     ; encaps a la clave estática del iniciador, 1088 bytes
           static-ek-r / null,  ; clave estática del responder, solo si hace falta
           ? pad]
```

**Procedimiento**

- El iniciador genera para **cada conexión** un nuevo par de claves efímero
  `(dk-e, kem-ek)`. Si conoce la clave estática `ek-r` del responder, calcula
  `(ss-r, kem-ct-r) = Encaps(ek-r)`.
- El responder DEBE comprobar `kem-ek` (y, en su caso, `static-ek-i`) según FIPS 203
  (longitud y comprobación de módulo), y `static-ek-i` contra el hash del ID de par del
  iniciador. En caso contrario, aborta. Calcula `(ss-e, kem-ct) = Encaps(kem-ek)`,
  `ss-r = Decaps(dk-r, kem-ct-r)` y, si conoce `ek-i`, `(ss-i, kem-ct-i) = Encaps(ek-i)`.
- El iniciador calcula `ss-e = Decaps(dk-e, kem-ct)` y `ss-i = Decaps(dk-i,
  kem-ct-i)` y borra `dk-e` de inmediato.
- Después, las claves de transporte se vuelven a derivar:

  ```
  (k1, k2)   = claves de los dos CipherStates de Noise Split()   ; k1: iniciador → responder
  h          = hash de handshake de Noise
  (k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)
  ```

  `HKDF` es la función de la especificación Noise (sección 4.3) con BLAKE2s; `h`
  asume el papel de la chaining key. Ambos CipherStates de transporte se reinicializan con
  `k1'` y `k2'`, respectivamente, y nonce 0. `k1`, `k2` y todos los `ss` se borran.

**Almacenar en caché y obtener claves estáticas**

- Las claves estáticas se guardan en caché por ID de par después de comprobarlas contra el hash
  del ID de par (límite en la sección 9.2). Proceden de esta caché, de
  registros de direcciones o de tickets (sección 2).
- El iniciador envía `static-ek-i` si conoce `ek-r` y supone que el
  responder no conoce `ek-i` (p. ej., en el primer contacto); si no, `null`. Si no conoce
  `ek-r`, DEBE enviar `static-ek-i = null`: la conexión sirve entonces solo para la
  obtención, y la clave no se usaría hasta la siguiente.
- El iniciador DEBERÍA recordar en la caché si el responder conoce `ek-i`:
  conocida tras una conexión en la que `kem-ct-i` estaba presente; desconocida tras
  `kem-ct-i = null`. Un error solo cuesta un restablecimiento.
- **El iniciador no conoce `ek-r`** (obtención): envía `kem-ct-r = null`. El
  responder responde con `kem-ct` como siempre, `kem-ct-i = null` y `static-ek-r`, y
  después cierra la conexión. El iniciador comprueba la clave contra el ID de par
  y según FIPS 203, la guarda y vuelve a establecer la conexión. Si la clave no coincide, el ID de
  par es incorrecto (p. ej., mal escrito): el iniciador no vuelve a establecer la conexión y
  DEBERÍA comunicarlo a la aplicación como un error propio, no como «inaccesible».
- **El responder no conoce `ek-i`** y no la ha recibido: responde con
  `kem-ct-i = null` y `static-ek-r = null` y cierra la conexión. El iniciador
  vuelve a establecerla y envía entonces `static-ek-i`.
- `static-ek-r` solo puede aparecer si `kem-ct-r` era `null`; de lo contrario, HELLO_R es un
  error de conexión (5.1).
- Por una conexión en la que un `kem-ct-r` o `kem-ct-i` era `null`, NO DEBEN enviarse
  frames. Sirve únicamente para obtener la clave. En la obtención
  (`kem-ct-r = null`), el iniciador DEBERÍA por ello no enviar `token-ref`s (17 bytes
  ahorrados por token). El responder la cierra
  directamente tras HELLO_R; la espera aleatoria de la sección 4 solo se aplica a
  los handshakes fallidos.
- Por cada solicitud de conexión, el iniciador la restablece como máximo **dos veces**
  (obtención de `ek-r`, después `static-ek-i`). Si el responder exige después otro
  restablecimiento, es un error de conexión (5.1).

**Seguridad**

- **Responder autenticado**: las claves de transporte dependen de `ss-r`, y `ss-r` solo lo
  conoce quien tiene la clave estática privada del responder. Lo que el iniciador
  envía solo puede leerlo el responder auténtico. Todo mensaje que el iniciador
  puede descifrar procede del responder auténtico.
- **Iniciador autenticado**: igualmente mediante `ss-i`. El responder lo sabe en cuanto el
  primer mensaje de transporte del iniciador es válido. Según la sección 4, de todos modos
  solo puede reaccionar justo a partir de entonces. Así que no se añade ningún round trip.
- **Híbrido**: un atacante tiene que romper X25519 (Noise) *y* ML-KEM-768 para
  suplantar a un lado o leer el tráfico. Un ordenador cuántico por sí solo no basta, y una
  debilidad de ML-KEM por sí sola tampoco.
- **Forward secrecy** también frente a ordenadores cuánticos mediante `ss-e`: si más adelante
  se conoce una clave estática, el tráfico grabado sigue protegido.
- Todos los datos KEM van en las cargas útiles cifradas y están ligados al handshake
  mediante `h`. Un replay del mensaje 1 no consigue nada, porque `dk-e` y `dk-i`
  solo los conoce el iniciador auténtico.
- Las reglas de la sección 4 se aplican sin cambios, también el bloqueo de envío del responder.

**Tamaño** (sin tokens, nivel de metadatos 0; el nivel 1 añade 137 bytes por mensaje)

| Caso | Mensaje 1 | Mensaje 2 | Total |
|---|---|---|---|
| Ambas claves estáticas conocidas (caso normal) | 2465 | 2251 | **4720 bytes** |
| Primer contacto, `ek-r` de registro/ticket, `static-ek-i` incluida | 3651 | 2251 | **5906 bytes** |
| Primer contacto sin `ek-r`: obtención y restablecimiento (2 RTT más) | | | **9632 bytes** |

**Por qué así**: Noise-HFS no está disponible en las bibliotecas extendidas (Go
`flynn/noise`) o solo con el antiguo Kyber (Rust `snow`). Esta solución funciona
con cualquier biblioteca Noise que exponga las claves de Split y `h`. La parte clásica
del híbrido ya procede de Noise, por lo que no hace falta un KEM híbrido propio como
X-Wing. La autenticación mediante KEM es bastante más barata que mediante
firmas (con ML-DSA-44 en ambos lados serían ~7,4 KB, con ML-DSA-65 ~9,2 KB)
y no requiere firmas PQ en los pares.

## 5. Fase de datos

- El texto en claro de cada mensaje de transporte Noise es una **secuencia CBOR** de uno
  o varios frames (máx. 65519 bytes de texto en claro).
- Un frame DEBE caber completo en un mensaje Noise. No debe repartirse entre varios
  mensajes (excepción: nivel de metadatos 2, sección 5.3). Un valor individual queda así
  limitado a poco menos de 64 KB. Los datos mayores se transfieren por partes mediante un
  flujo (kind 1 a 3).
- Los valores y su codificación se definen en la sección 5.4. Un decodificador DEBE limitar la
  profundidad de anidamiento de CBOR (DEBEN soportarse al menos 32 niveles;
  los frames con anidamiento más profundo PUEDEN tratarse como error de conexión).
- Los transportes de flujo de bytes DEBERÍAN desactivar Nagle (`TCP_NODELAY`). La agrupación
  del protocolo asume su función.
- Las implementaciones DEBERÍAN agrupar los frames que se generen antes de que el runtime
  vuelva a esperar entradas (en la misma pasada del bucle de eventos, o antes del siguiente
  write). Una ráfaga entera cuesta entonces 18 bytes una sola vez
  (2 bytes de longitud + 16 bytes de MAC). Esto se aplica expresamente también a los elementos
  que un handler envía uno tras otro, esperando cada vez solo al envío: mientras haya
  créditos y no llegue nada de la red, salen juntos. En JavaScript no basta para ello un
  microtask (entre dos `await` solo hay microtasks); el vaciado se hace,
  p. ej., con `setImmediate`.
- **No hay keepalive ni ping en el protocolo**. La vitalidad se deriva del
  transporte (keepalive de TCP/QUIC, idle timeout). La inactividad genera 0 bytes.
  Las conexiones DEBERÍAN cerrarse tras un idle timeout y volver a establecerse cuando haga
  falta; antes del cierre sale una vez `$goaway` (motivo 1, 6.6). Solo se mantienen abiertas
  las conexiones con los relays en los que hay una reserva (13.3) y con los pares permanentes
  (13.1).
- **Vitalidad en tres niveles** (desde 0.70; PLANUNG 66):
  1. Todo transporte DEBE detectar un par muerto en unos 60 s, a
     su manera y sin bytes en el protocolo: TCP con keepalive en ambos lados (tras
     30 s de silencio, 3 sondas a intervalos de 10 s; donde no se pueda fijar el número de
     sondas, intervalos más cortos, p. ej., en Windows 10 sondas cada 3 s), QUIC con su
     plazo de inactividad, WebSocket con ping/pong (3.1); el transporte local no necesita nada.
  2. Plazos por llamada en el llamado, independientes del transporte (9.2):
     - **Duración máxima**: las llamadas (kind 0) y los handlers de NOTIFY terminan tras
       `limits.handlerTimeoutS` (valor predeterminado 300 s, 0 = nunca). El nodo cancela el
       handler y envía `ERROR 504` (en NOTIFY nada; solo se entera el hook). Los flujos
       (kind 1–3) no tienen duración total, porque pueden durar mucho
       (`node.load.watch`, un terminal sobre dúplex). `"timeoutS"` en `$describe` (7.2)
       sustituye el valor predeterminado por método para cualquier tipo (0 = nunca).
     - **Envío bloqueado**: si el llamado, al enviar un elemento, espera créditos más tiempo
       que el `timeoutS` del método, la llamada termina con `ERROR 504`. Solo con
       `timeoutS`, no con el valor predeterminado: un lector que no da créditos está en pausa
       (vídeo, descarga), y eso puede durar todo lo que haga falta.
  3. Señales de vida solo con llamadas abiertas: si un lado tiene llamadas abiertas (propias o
     entrantes) y no ha recibido nada durante 30 s, llama a `$ping` (ID 6), como máximo
     uno a la vez. Cuenta cualquier respuesta, también `ERROR` (p. ej., `429`). Si en 30 s no
     llega ninguna, la conexión se considera perdida: se cierra, y todas las llamadas
     terminan localmente con `502`. El ping no ocupa plaza entre las llamadas abiertas
     propias (6.5); de lo contrario, los flujos en silencio podrían retenerlo. `$ping` se
     responde siempre, también antes de la admisión (8.10) y sin comprobación de derechos; tras
     el `$goaway` propio, con `ERROR 421` (6.6), que también es una señal de vida. En
     reposo sigue siendo 0 bytes. Esto cubre los relays (13.3; allí el keepalive solo llega
     hasta el relay) y los programas colgados cuya máquina aún responde a los keepalives. Un
     lector en pausa pero vivo responde al ping; por tanto, la pausa sigue estando permitida.
     Un `node.conn.hold` abierto (13.1) no cuenta aquí: no provoca ningún `$ping`, para que una
     conexión mantenida siga en 0 bytes en reposo (desde 0.102).

### 5.1 Errores de conexión

Algunos errores no pueden atribuirse a ninguna llamada. En estos casos, la conexión DEBE
cerrarse **sin ningún mensaje más**:

- error de MAC al descifrar un mensaje Noise,
- prefijo de longitud o mensaje mayor de lo permitido,
- CBOR no válido, tipo de frame desconocido o un frame que no se ajuste al Anexo C,
- profundidad de anidamiento superada,
- `CALL` con un ID que aún esté activo en el receptor, o con paridad errónea
  (sección 6.1).

`ERROR 400` se aplica solo a errores dentro de una llamada. Cuando termina una conexión, todas
las llamadas abiertas terminan **localmente** con el código 502 (sección 6.4). Este código
nunca se envía.

### 5.2 Conexiones duplicadas

Si entre dos pares existen varias conexiones (p. ej., porque ambos se marcaron
al mismo tiempo o porque más tarde se logra un camino directo), una de ellas es la
**preferida**. Las llamadas nuevas solo van ya por ella y las demás se desmantelan. Ambos
lados la determinan sin ponerse de acuerdo, por este orden:

1. Una conexión directa tiene prioridad sobre una a través de un relay (13.3). Ambos lados
   saben si su conexión pasa por un relay.
2. En los demás casos, tiene prioridad la conexión cuyo iniciador tiene el ID de par menor
   byte a byte.
3. Si ambas tienen el mismo iniciador (p. ej., un restablecimiento tras un cambio de red),
   tiene prioridad la más reciente.

- Una conexión en la que un lado ya ha dicho `$goaway` (6.6) no es nunca la preferida.
- Las conexiones por el transporte local (11.1) quedan fuera de esta regla: no se
  desmantelan ni desplazan a ninguna otra. Una de ellas solo es la preferida si no hay
  ninguna a través de la red.
- **Desmantelamiento** (desde 0.111): el lado envía `$goaway` (6.6), con el motivo 4 si una
  conexión a través de un relay cede ante una directa y con el motivo 2 en los demás casos.
  Las llamadas en curso terminan con normalidad. Cuando ambos lados han dicho `$goaway` y ya
  no hay ninguna llamada abierta, la conexión se cierra de inmediato; si del lado remoto no
  llega ningún `$goaway`, solo tras 2 s sin llamadas abiertas y sin tráfico.
- El lado remoto todavía puede llamar por la conexión perdedora antes de haber leído el
  `$goaway`. Esa llamada recibe `ERROR 421` y su handler no se ha ejecutado (6.4). Puede
  reintentarse por la conexión preferida; `nodeCall` lo hace por sí mismo (13.1).
- **Nota**: si un programa abre con la misma clave dos conexiones con el mismo nodo (p. ej.,
  la aplicación y el comando con la misma identidad), el nodo desmantela una de ellas. Las
  llamadas nuevas por esa conexión terminan con `421`; quien administra las conexiones por su
  cuenta llama entonces por la otra.
- Si excepcionalmente los dos lados consideran preferidas conexiones distintas (p. ej., dos
  casi simultáneas del mismo iniciador), cada uno puede desmantelar la otra. En ese caso
  surge una nueva la próxima vez que haga falta; con los pares permanentes, de inmediato
  (13.1).
- Cómo se alcanza un par lo regula el gestor de conexiones (13.1). Un pool sin él recibe
  para ello de la aplicación una función de marcado. Las solicitudes simultáneas al mismo par
  DEBERÍAN marcar una sola vez.

### 5.3 Protección de los metadatos

Incluso cifrados, el tamaño y el momento de los mensajes revelan mucho: `echo("hi")` sin
protección mide siempre exactamente 26 bytes. Por eso, una red elige un **nivel de
metadatos**. Se negocia en el HELLO (sección 4, `features` bits 0–1).

| Nivel | Nombre | Protección | Coste |
|---|---|---|---|
| 0 | desactivado | ninguna | ninguno |
| 1 | **Padding** (**predeterminado**) | los tamaños se redondean, HELLO tiene tamaño fijo | mensajes pequeños 26 → 82 bytes; desde ~100 bytes como máximo +11,6 %, normalmente 1–3 %; handshake +276 bytes (`classic`) o +274 bytes (`pq`); en reposo sigue 0 bytes |
| 2 | **Constante** | además, momentos, volumen y actividad | tráfico de cobertura mientras la conexión esté abierta, p. ej., 10,2 KB/s ≈ 900 MB/día por sentido con 1024 bytes cada 100 ms |

**Frame de padding**: `PAD = [6, bytes]` (sección 6.1). El receptor lo ignora
en todos los niveles.

**Nivel 1**: cada mensaje de transporte Noise se rellena con uno o dos frames `PAD` hasta
el tamaño objetivo `Z` (L = longitud de los demás frames en texto en claro):

```
Padmé(n): E = floor(log2 n); S = floor(log2 E) + 1; m = 2^(E − S) − 1
          return (n + m) & ~m
Z = min(65519, max(64, Padmé(L + 3)))
```

Si `Z − L` es menor que 3 (solo justo por debajo del tamaño máximo), se omite el padding.
Padmé revela a través de la longitud como máximo O(log log L) bits (Nikitin et al., 2019). Se
permiten dos frames `PAD` porque, debido a los campos de longitud de CBOR, algunos tamaños no
se pueden alcanzar exactamente con uno solo (`Z − L` = 27 o 260). El emisor DEBERÍA usar un
único `PAD` si encaja exactamente; si no, primero uno vacío (3 bytes) y
después uno con el resto; el contenido son bytes cero. Los receptores aceptan cualquier
reparto y cualquier contenido. Los frames `PAD` van al final del mensaje.

**Nivel 2**: cada lado envía, a un ritmo fijo `T`, exactamente un mensaje Noise con `S` bytes
de texto en claro, también sin datos. Los frames esperan al siguiente tic. En este nivel, el
texto en claro tiene un formato propio:

```
plaintext = uint16be(n) ‖ n bytes de datos de frames ‖ (S − 2 − n) bytes cero
```

Los datos de frames de todos los mensajes de un sentido forman juntos **una** secuencia CBOR.
Aquí un frame puede extenderse a lo largo de varios mensajes; el presupuesto de bytes (9.2)
cuenta también para los frames aún incompletos. No hacen falta frames `PAD`.

- Valores predeterminados: `S = 1024`, `T = 100 ms`. Una red PUEDE fijar otros valores. Todos
  los nodos de una red DEBEN usar los mismos valores.
- **Estricto** (predeterminado): como máximo un mensaje por tic; el rendimiento queda limitado
  a `S/T`. **Con ráfagas** (configurable): se permiten más mensajes de tamaño `S` en el mismo
  tic. El volumen de las transferencias grandes es entonces visible.
- Las conexiones con pares configurados permanecen abiertas de forma permanente (sin idle
  timeout), para que el establecimiento y el cierre no revelen actividad.
- pkarr está desactivado (sección 2).

**Camuflaje** (independiente del nivel): a través de `/tls/ws` en el puerto 443 (3.1), una
conexión parece HTTPS normal. En otro caso, el protocolo se reconoce por los tamaños del
handshake. TLS se suma aquí a Noise; este doble cifrado solo existe
donde TLS es necesario (3.1).

**Lo que sigue visible**: quién habla con quién a nivel IP (solo lo ocultan los relays o una
red de anonimización como Tor), la dirección de un responder y con ello prácticamente su
identidad, y en el nivel 1 el primer contacto (entonces `static-ek-i` va en el HELLO).

### 5.4 Valores y codificación

Todos los datos CBOR del protocolo (frames, HELLO, manifiesto, registros, resultados) usan
el mismo **modelo de valores**. Garantiza que JS (solo `number`) y Go/Rust (enteros y números
de coma flotante separados) codifiquen igual el mismo valor; de lo contrario, los hashes y
los recuentos de bytes no coinciden.

| Regla | Contenido |
|---|---|
| W1 Valores | `null`, `false`, `true`, entero, número de coma flotante, bytes, texto (UTF-8), array, map. Sin tags, sin `undefined`, sin otros valores simples. |
| W2 Enteros | De −2^63 a 2^64 − 1, siempre en la forma más corta. |
| W3 Coma flotante | Los valores enteros dentro del rango de los enteros se codifican como **entero** (1.0 → `01`). `-0` sigue siendo de coma flotante. En los demás casos, la forma más corta (16, 32 o 64 bits) que conserve exactamente el valor; NaN siempre `f97e00`. |
| W4 Longitudes | Solo longitudes definidas en la forma más corta; ninguna longitud indefinida. |
| W5 Maps | Claves solo de texto o entero, únicas, ordenadas byte a byte según su codificación (RFC 8949 §4.2.1). |
| W6 Decodificador | Rechaza todo lo demás, también la codificación no canónica (p. ej., recodificando y comparando). Todo error en los frames es un error de conexión (5.1). Lo que un decodificador acepta, el codificador lo vuelve a codificar exactamente en los mismos bytes; la única excepción es el contenido de `pad` en el HELLO (4). |
| W7 Profundidad | El array del frame cuenta como nivel 1. Las implementaciones DEBERÍAN soportar 40 niveles (DEBEN ser al menos 32). |
| W8 Campos de frame | `id`, `method`, `code` y `n` son como máximo 2^53 − 1, para que JS los represente exactamente como `number`. Los valores mayores son un error de conexión. |

Consecuencia para los esquemas (7.2): un valor de tipo `float` puede llegar como entero.

## 6. Modelo de llamada: una primitiva en lugar de cuatro tipos

muxrpc tiene `async`, `source`, `sink` y `duplex` como tipos de wire separados. Aquí hay
**una única estructura: la llamada**. Consta de

1. argumentos,
2. opcionalmente un **flujo de entrada** (llamante → llamado),
3. opcionalmente un **flujo de salida** (llamado → llamante),
4. un **resultado final** o un **error**.

Qué partes tiene una llamada lo fija el método en el manifiesto (`kind`, campo de bits).
El formato de wire es igual para todos los tipos:

| kind | Bits            | equivale en muxrpc | Significado                              |
|------|-----------------|--------------------|------------------------------------------|
| 0    | –               | async              | argumentos → resultado                   |
| 1    | input           | sink               | argumentos + flujo de entrada → resultado |
| 2    | output          | source             | argumentos → flujo de salida + resultado |
| 3    | input\|output   | duplex             | ambos                                    |
| 4    | notify          | –                  | argumentos, **sin respuesta, sin ID**    |

Frente a muxrpc se añade:
- **un resultado final también en los flujos** (p. ej. una subida que al final devuelve una suma
  de comprobación, o mensajes de progreso con un resultado al término),
- **`notify`** para llamadas sin respuesta (fire-and-forget), el mensaje más barato,
- **tratamiento separado de la cancelación y el final**: `DONE` termina de forma regular,
  `ERROR` cancela (en ambos sentidos, también por parte del llamante),
- **control de flujo por llamada** con créditos.

En los lenguajes esto se plasma de forma idiomática: async iterators en JS, iteradores o
channels en Go, `Stream` en Rust. La cancelación por parte de la aplicación se desencadena de
forma igualmente idiomática: `AbortSignal` en JS, `context` en Go, descartar (`drop`) en Rust.
En Rust, un handler cancelado termina al descartarse su future; allí la limpieza solo es
posible mediante `Drop`.

**Forma de las bibliotecas** (informativo, igual en los tres lenguajes):

| | Llamante | Llamado (handler) |
|---|---|---|
| kind 0 | `call(conn, methode, args)` → resultado | `(call) → Ergebnis` |
| kind 4 | `notify(conn, methode, args)`, sin respuesta | `(call)`, resultado descartado |
| kind 2 | `source(conn, methode, args)` → items más resultado | `(call, in, out) → Ergebnis`, `in` está vacío |
| kind 1 | `sink(conn, methode, args, items)` → resultado | `(call, in, out) → Ergebnis`, `out` no acepta nada |
| kind 3 | `duplex(conn, methode, args)` → enviar, cerrar, items, resultado | `(call, in, out) → Ergebnis` |

- Son funciones libres sobre la conexión, no métodos de un objeto.
- `methode` es el nombre o el ID. A través del nombre, la biblioteca comprueba el kind
  (6.2) y rechaza localmente con 400 una llamada errónea, sin enviar nada.
- `in` lee la entrada hasta su `DONE`; `out` envía items y espera cuando no hay crédito
  (6.3). El resultado del handler sale como `DONE`, un error como `ERROR`.
- Una cancelación propia (señal, `cancel`, fin de un bucle, `drop`) envía `ERROR 499`.
  La lectura y el envío comprueban la cancelación antes de cada paso; los items almacenados
  en el búfer ya no llegan después a la aplicación. El resultado de una llamada cancelada es
  la cancelación.
- Los items de una llamada solo pueden leerse una vez. Un resultado que nadie recoge no
  genera ninguna advertencia.
- Los errores que no van al lado remoto (handlers de NOTIFY, todo lo que sale como
  `ERROR 500`) los notifica un hook `onHandlerError(methode, fehler)` para registrarlos.
  Un fallo abrupto del handler (excepción, `panic`) sale como `ERROR 500` sin texto y va
  al hook.
- El nivel inferior (llamada mediante el ID, apertura de un flujo, envío o lectura de un solo
  item) sigue siendo accesible para herramientas y pruebas.

Por lenguaje:

| | Llamante | Handler para flujos | Cancelación |
|---|---|---|---|
| TS | `call(conn, "add", [1, 2])`, `source(…)` es async iterable con `.result`, `sink(…, iterable)`, `duplex(…)` con `send`/`close` | `(call, input, output, signal)` | `AbortSignal`, `cancel()`, `break` |
| Go | `Call(ctx, conn, "add", 1, 2)`; `Source`/`Duplex` devuelven un flujo, que se lee con `Items(ctx, s)` (`iter.Seq2`), y el resultado con `StreamResult`; `Sink(ctx, conn, m, args, iter.Seq)` | `(ctx, req, in, out)` | `ctx`, `break` |
| Rust | `call(&conn, "add", args)`; `source`/`duplex` devuelven un flujo, que se lee con `stream_recv`, y el resultado con `stream_result`; `sink(…, IntoIterator)` o `sink_open` para entradas que se van generando poco a poco | `(call, input, output)` con `input_next` y `output_send` | `drop` |

- La llamada entrante se llama `Call` en TS y Rust, y `Request` en Go, porque allí la
  función `Call` necesita ese nombre. En Rust, la entrada y la salida del handler se llaman
  `Input` y `Output`, porque allí `send` y `recv` los ocupa el transporte.
- Los métodos se pasan como nombre o como ID (TS `string | number`, Go parámetro de tipo
  `string | int | uint64`, Rust un enum o `impl Into`).

### 6.1 Frames

```
NOTIFY = [0, method, args]
CALL   = [1, id, method, args]
ITEM   = [2, id, value]
DONE   = [3, id, ? result]
ERROR  = [4, id, code, ? message]
CREDIT = [5, id, n]
PAD    = [6, bytes]          ; se ignora (sección 5.3)
```

- `method` es el ID numérico del método según el manifiesto del llamado.
  Los ID < 24 cuestan 1 byte.
- `args` es siempre un array CBOR.
- El `id` lo asigna el llamante. **El iniciador usa ID impares, el respondedor ID pares**
  (incluido el 0). Así cada lado atribuye de forma inequívoca cada frame.
- `id`, `method`, `code` y `n` son como máximo 2^53 − 1 (5.4); los valores mayores son un
  error de conexión.
- El llamante no libera un ID hasta que ha **recibido** del llamado `DONE` o `ERROR`
  para esa llamada. Solo entonces puede volver a asignarlo. Un `ERROR` propio
  (cancelación) no libera el ID. El llamante DEBERÍA reutilizar preferentemente los ID
  pequeños libres para que cuesten 1 byte.

### 6.2 Desarrollo de una llamada

- El llamante envía `CALL`.
  - Si el método **no** tiene bit de input, el sentido llamante → llamado queda con ello
    cerrado.
  - Con el bit de input, el llamante envía `ITEM`s y semicierra su sentido con `DONE`
    (sin resultado).
- Si el bit de output está activado, el llamado envía `ITEM`s y termina la
  **llamada entera** con `DONE` (con resultado) o `ERROR`, incluso si la entrada sigue
  abierta. Los `ITEM`s del llamante que lleguen después se descartan; el llamante no
  envía más.
- El `DONE` del llamado DEBE llevar un resultado, si hace falta `null`. Un `DONE` del
  llamado sin resultado cuenta para el llamante como resultado `null`.
- `ERROR` de **cualquiera de los lados** termina la llamada. Una cancelación por parte del
  llamante es `ERROR` con código 499.
- Si el llamado recibe un `ERROR` del llamante para una llamada que todavía no ha
  terminado, DEBE responder con `ERROR 499`, sea cual sea el código que lleve el `ERROR` del
  llamante (p. ej. 400 tras una infracción de créditos). Con ello el llamante recibe en
  cualquier caso exactamente un `DONE` o `ERROR` final y después puede volver a asignar el ID
  con seguridad (sección 6.1). El llamante descarta los frames del llamado que lleguen antes
  de esta respuesta.
- Los frames dirigidos a ID desconocidos o terminados se ignoran, con la excepción de `CALL`
  (sección 5.1).
- Si una llamada termina cuando en el receptor todavía quedan `ITEM`s que la aplicación no
  ha recogido, este DEBERÍA entregarlos primero y notificar después el final o el error.
  Así pues, un error no descarta items que ya hayan llegado. Una cancelación propia
  los descarta.
- Un `NOTIFY` a un método con kind ≠ 4 se descarta en silencio. Un `CALL` a un método con
  kind 4 se responde con `ERROR 400`.
- Un `NOTIFY` no tiene respuesta, tampoco en caso de dirección errónea, falta de permiso o
  un error del handler. El resultado y los errores del handler NO DEBEN enviarse; una
  biblioteca DEBERÍA poder notificarlos localmente (p. ej. mediante un hook para
  registrarlos). Si una aplicación llama a un método por su nombre, la biblioteca DEBERÍA
  comprobar el kind a partir del manifiesto y rechazar localmente una llamada errónea, sin
  enviar nada.
- Si la conexión termina, los handlers en ejecución DEBERÍAN cancelarse, también los de los
  `NOTIFY`s.
- Si un resultado no cabe en un mensaje (sección 5) o no puede codificarse según
  5.4, el llamado envía `ERROR 500`. Los datos grandes van por flujos.
- La máquina de estados exacta de ambos lados figura en el Anexo E.

Ejemplo `echo("hi")`: `CALL [1,5,8,["hi"]]` = 8 bytes, `DONE [3,5,"hi"]` = 6 bytes.

Desarrollo de una cancelación:

```
Llamante                              Llamado
CALL  [1,5,9,[…]]        ──────────▶
                         ◀──────────  ITEM [2,5,…]
ERROR [4,5,499]          ──────────▶
                         ◀──────────  ITEM [2,5,…]   (ya estaba en camino, se descarta)
                         ◀──────────  ERROR [4,5,499] (el ID 5 queda ahora libre)
```

### 6.3 Control de flujo (créditos)

- Cada sentido de flujo comienza con **16 créditos**. Cada `ITEM` consume un crédito.
  Por tanto, el llamante solo tiene créditos con el bit de input y el llamado solo con el
  bit de output; en el sentido contrario, cada lado cuenta cuántos items le quedan por
  aceptar.
- Sin crédito, un emisor no puede enviar ningún `ITEM`.
- El receptor concede nuevos créditos con `CREDIT [id, n]`. DEBERÍA hacerlo en cuanto la
  aplicación haya procesado la mitad de la ventana (es decir, 8 items), y solo mientras
  el sentido esté abierto: tras el `DONE` de la entrada, el llamado no concede
  más. Un `CREDIT` para un sentido cerrado o inexistente se
  ignora.
- **Procesado** significa: entregado a la aplicación (p. ej. suministrado por el iterador).
  No está permitido conceder créditos por items que solo están en el búfer de la biblioteca;
  de lo contrario, un lector lento no tendría contrapresión.
- Los créditos y los items permitidos se saturan en 2^53 − 1. Así no se puede desbordar
  ningún contador mediante muchos frames `CREDIT`.
- Un receptor que recibe más items de los permitidos DEBE cancelar la llamada con
  `ERROR 400`.

### 6.4 Códigos de error

| Código | Significado                             |
|------|-------------------------------------------|
| 400  | infracción del protocolo en la llamada / argumentos no válidos |
| 403  | sin permiso                               |
| 404  | método desconocido                        |
| 421  | no aceptada: el llamado ya ha dicho `$goaway` en esta conexión (6.6). El handler no se ha ejecutado; la llamada puede reintentarse por otra conexión o con otro proveedor, aunque no sea idempotente. También localmente para las llamadas propias nuevas después de un `$goaway` (desde 0.111) |
| 429  | demasiadas llamadas abiertas (sección 6.5) |
| 499  | cancelada por el llamante                 |
| 500  | error en el handler                       |
| 503  | destino no alcanzable (relay, sección 13.3) |
| 504  | superada la duración máxima del handler, o demasiado tiempo sin créditos (4, 9.2) |
| 502  | conexión perdida – **solo local**, nunca se envía (sección 5.1) |

Los códigos 400–599 están reservados para el protocolo. Los códigos a partir de 1000 están
libres para las aplicaciones. Los códigos 0–399, 502 y 600–999 NO DEBEN enviarse. Un receptor
los trata como 500. `message` tiene como máximo 1024 bytes de longitud; un emisor trunca los
textos más largos en un límite de carácter.

### 6.5 Límites

- Un nodo DEBE limitar por conexión el número de llamadas **entrantes** abiertas
  simultáneamente. Se recomiendan 64. Un `CALL` por encima de este límite se responde con
  `ERROR 429`, un `NOTIFY` por encima de este límite se descarta en silencio.
- Una llamada cuenta como abierta desde el `CALL` hasta que el llamado ha enviado `DONE` o
  `ERROR`. Un `NOTIFY` DEBE contar como abierto mientras se ejecuta su handler; de lo
  contrario, un par podría arrancar con `NOTIFY`s un número arbitrario de handlers a la vez.
- Un **llamante** NO DEBERÍA tener abiertas más de 64 llamadas propias por conexión;
  las demás DEBERÍAN esperar localmente. De lo contrario, una ráfaga agrupada (5) recibe
  `ERROR 429` para todo lo que supere el límite del par.
- Junto con los créditos (sección 6.3), el tamaño de frame (sección 5) y el presupuesto de
  bytes por conexión (sección 9.2), queda así limitada la memoria que un par puede ocupar en
  el otro extremo. Los créditos por sí solos no bastan para ello: 64 llamadas × 16 items ×
  casi 64 KB serían hasta 64 MB. Por eso el presupuesto de bytes de 8 MB es
  obligatorio (DEBE), no una mera recomendación.
- El presupuesto de bytes PUEDE estimar el tamaño de un item (según el tamaño codificado,
  p. ej. la longitud de bytes y texto más unos pocos bytes por valor). Superado el
  presupuesto, la conexión no sigue leyendo después del mensaje actual; por tanto, se excede
  como máximo en un mensaje (65519 bytes). Los items de una llamada terminada dejan de
  contar: entonces pertenecen a la aplicación.
- Los búferes del transporte para mensajes aún no descifrados DEBERÍAN mantenerse pequeños
  (unos pocos mensajes), para que el presupuesto limite realmente la memoria.
- **Nota para las aplicaciones**: mientras el presupuesto está lleno, en toda la conexión
  tampoco llegan los `DONE`, `ERROR` y `CREDIT` de otras llamadas. Quien espera el
  resultado de otra llamada de la misma conexión antes de recoger items se
  bloquea a sí mismo. Por tanto, hay que recoger los items (o cancelar el flujo) antes de
  esperar a otras llamadas. Un flujo retiene como máximo 16 items (casi 1 MB); el
  presupuesto solo lo alcanzan más de 8 flujos llenos sin recoger.

### 6.6 Cierre

Los frames salen agrupados a través de una cola (5). Un cierre brusco
(`closeRpc`) descarta lo que todavía quede en ella; un `NOTIFY` enviado poco antes se pierde
así, porque no tiene una respuesta a la que se pudiera esperar (hallazgo L21). Por eso toda
implementación DEBE poder también cerrar de forma ordenada (`closeRpcGracefully` /
`CloseRPCGracefully` / `close_rpc_gracefully`, con plazo, valor predeterminado 2 s):

1. Lo que hay en la cola todavía sale.
2. Después, ese lado cierra únicamente su sentido de envío (TCP: FIN). El lado remoto lee el
   final y cierra como en cualquier final de conexión; solo entonces cierra también este lado.
   Así no se pierde nada de lo que el lado remoto todavía envíe, y ningún reset descarta
   datos que estén en camino.
3. Si el final no llega antes de que venza el plazo, cierra bruscamente.

**`$goaway`** (desde 0.111; ID 2^20, 7.1): antes del cierre ordenado, un lado anuncia que ya
no acepta llamadas en esta conexión. Así no se pierde ninguna llamada que esté en camino en
ese momento. Es un `NOTIFY` con un motivo, como máximo uno por sentido:

| Motivo | Nombre | Cuándo |
|---|---|---|
| 0 | fin | El nodo o el programa termina la conexión |
| 1 | inactividad | idle timeout (5, 9.2) |
| 2 | duplicada | se prefiere otra conexión con el mismo par (5.2) |
| 3 | límite | se ha alcanzado un límite (9.2) |
| 4 | directa | una conexión directa sustituye a la que pasa por un relay (5.2, 13.1) |

- El motivo solo indica con qué rapidez merece la pena volver a conectar (13.1). Un motivo
  desconocido, ausente o erróneo cuenta como 0.
- **Después de su propio `$goaway`**, un lado responde a todo `CALL` nuevo con `ERROR 421`,
  también a `$ping`, y no arranca ningún handler. Lo comprueba antes del límite de llamadas
  abiertas (6.5) y antes de la admisión (8.10). Los `NOTIFY`s nuevos los descarta. Las
  llamadas en curso en ambos sentidos llegan a su fin con normalidad.
- **Después del `$goaway` del lado remoto**, un lado sigue atendiendo las llamadas de aquel
  hasta que dice a su vez `$goaway`.
- En ambos casos no empieza nada nuevo en esta conexión: las llamadas propias nuevas terminan
  localmente con `421`, también las que todavía esperan una plaza libre (6.5). Solo continúa
  el `$ping` propio (5).
- **Cierre**: cuando ya no queda nada abierto (llamadas en ambos sentidos y handlers de
  `NOTIFY` en ejecución) y ha llegado el `$goaway` del lado remoto, el lado cierra de
  inmediato de forma ordenada, como arriba. Si este falta, porque el lado remoto no conoce
  `$goaway`, cierra tras 2 s sin llamadas abiertas y sin tráfico. Un lado remoto sin
  `$goaway` descarta el `NOTIFY` (6.2).
- Un respondedor envía su `$goaway`, como todo frame propio, solo después del primer mensaje
  de transporte del iniciador (4).
- `closeRpcGracefully` envía primero `$goaway` con el motivo 0. Quien quiera esperar a que
  acaben las llamadas en curso usa `goawayRpc` (TS), `GoawayRPC` (Go) o `goaway_rpc` (Rust),
  con un motivo y un tiempo máximo de espera.
- **Terminar un nodo**: `$goaway` con el motivo 0 en todas las conexiones, como máximo 2 s
  para las llamadas en curso; después, cerrar de forma ordenada y, por último, bruscamente.
- El cierre brusco (`closeRpc`) y los errores de conexión (5.1) no envían ningún `$goaway`.

Para el cierre ordenado rige además:

- Un transporte sin semicierre (named pipe del transporte local en Windows,
  11.1) se cierra por completo tras el paso 1; lo que se ha escrito llega igualmente (el nodo
  vacía su pipe antes de desconectar).
- Las llamadas abiertas terminan localmente con `502`, como en cualquier final de conexión
  (6.2). Quien necesite sus resultados los espera antes.
- Cerrar de forma ordenada significa: los frames han salido, no que el handler se haya
  ejecutado. Quien necesite saberlo usa una llamada (kind 0) en lugar de `NOTIFY`.
- Las herramientas (p. ej. el comando `alligator`) DEBERÍAN cerrar de forma ordenada al
  final.

## 7. Manifiesto

- El manifiesto describe los métodos que ofrece un nodo:
  `[* [name, id, kind]]`, **ordenado por `name`** (UTF-8 byte a byte), codificado de forma
  determinista (5.4).
- Los nombres y los ID DEBEN ser únicos. Un nombre no está vacío, es UTF-8 válido y
  no empieza por `$` (7.1). Los nombres DEBERÍAN constar únicamente de letras ASCII
  (`A–Z`, `a–z`), cifras (`0–9`) y los caracteres `_ . : / -`, y tener como máximo 128 bytes
  de longitud; solo tales nombres pueden autorizarse individualmente con tokens (8.3). Los ID
  están entre 8 y 2^53 − 1, excepto de 2^20 a 2^21 − 1 (reservados para el protocolo, 7.1,
  desde 0.84). El receptor DEBE rechazar un manifiesto que no esté ordenado estrictamente por
  nombre o que incumpla estas reglas. Nota: en JS, `<` y `sort()` comparan unidades UTF-16;
  fuera del BMP (p. ej. emojis) esto difiere del orden por bytes UTF-8.
- `manifest-hash = BLAKE2s-256(manifest-bytes)[0..16]`. El manifiesto vacío es `80`
  con el hash `fc8447d55641beee0c65d385e8d8539a`.
- Un nodo que no ofrece nada tiene el manifiesto vacío y envía su hash en el HELLO. No
  existe un valor especial para «sin manifiesto» (algo así como 16 bytes a cero): si el par
  carga entonces `$manifest`, el resultado no coincide con el hash, y DEBE
  cerrar la conexión. Las bibliotecas DEBERÍAN poner en el HELLO el hash del manifiesto vacío
  como valor predeterminado y rechazar un HELLO con una longitud de hash errónea con un
  mensaje claro, en lugar de solo «el handshake ha fallado» („Handshake fehlgeschlagen“).
- Un llamante carga el manifiesto del par solo si todavía no conoce el hash, y no antes
  de su primera llamada propia. DEBE comprobar el hash y DEBERÍA guardar en caché los
  manifiestos de forma permanente por hash. Si el resultado de `$manifest` no coincide con
  el hash del HELLO, DEBE cerrar la conexión.
- Las descripciones, los textos de uso, etc. **no** forman parte del manifiesto. Las
  herramientas (CLI) los obtienen cuando los necesitan mediante un método propio.
- Los ID de método los asigna el llamado. DEBERÍA mantenerlos estables (añadir los métodos
  nuevos al final) para que las cachés sigan siendo válidas mucho tiempo. Los métodos de uso
  frecuente DEBERÍAN recibir ID < 24.

### 7.1 Métodos de protocolo reservados

Los nombres con `$` son métodos de protocolo con ID fijos. No figuran en el manifiesto.
Los ID **0–7 están reservados para métodos de protocolo**. Los métodos de aplicación empiezan
en el ID 8. Con ello quedan 16 ID de 1 byte (8–23) para las aplicaciones. Desde 0.84 (PLANUNG
EL22), los ID **2^20 a 2^21 − 1** (1 048 576 a 2 097 151) también pertenecen al protocolo:
un manifiesto con un ID así no es válido (7), las bibliotecas los rechazan ya al arrancar
un servicio, y una llamada a un ID así sin método definido da `ERROR
404`. 2^20 es de `$goaway`; el siguiente método de protocolo recibe 2^20 + 1.

| ID | Nombre        | kind | Argumentos                  | Resultado                        | Permiso      |
|----|---------------|------|-----------------------------|----------------------------------|--------------|
| 0  | `$manifest`   | 0    | `[]`                        | bstr: bytes del manifiesto       | siempre¹     |
| 1  | `$token`      | 0    | `[token-ref]`               | `[token-bytes, ? seal, ? root-pq-key]` (sección 8.11) | siempre      |
| 2  | `$lookup`     | 0    | `[peer-id]`                 | `[* address-record]`             | como los métodos de aplicación (sección 8) |
| 3  | `$revocations`| 2    | `[root-id, since: uint]` | Items: entradas con `seq > since`, en orden ascendente; resultado: la `seq` más alta, `null` si el root es desconocido (8.8) | siempre¹ (con rate limit) |
| 4  | `$describe`   | 0    | `[]`                        | Mapa: nombre → descripción (7.2) | siempre¹     |
| 5  | `$present`    | 0    | `[[* token-ref]]`           | `null` (tras la verificación)    | siempre      |
| 6  | `$ping`       | 0    | `[]`                        | `null` (4)                       | siempre      |
| 7  | `$invite`     | 0    | `[code: bstr .size 16, ? back: [root-id, token-result]]` (`back` desde 0.85) | `[root-id, token-result]` (2, desde 0.84) | siempre², solo a través de la red y solo con `invite` (11.4) |
| 2^20 | `$goaway`   | 4    | `[grund: uint]` (6.6)       | – (sin respuesta)                | siempre (desde 0.111) |

¹ En modo cerrado (sección 8.10), solo cuando el par ha sido admitido.
² También antes de la admisión, con frenos propios (9.2).

- Una llamada a un ID reservado sin método definido (o todavía no implementado)
  se responde con `ERROR 404`. `$manifest` y `$describe` con argumentos ≠ `[]`
  se responden con `ERROR 400`.
- `$token` con algo distinto de exactamente una `bstr` de 16 bytes, y `$present` con algo
  distinto de una lista de tales `bstr`, se responden con `ERROR 400`. Si el
  nodo no reconoce la referencia de `$token` como un token propio, responde con `ERROR 404`.
- `$revocations` con algo distinto de `[bstr, uint]` se responde con `ERROR 400`.
  Un nodo sin almacenamiento para revocaciones responde con `ERROR 404`.
- `$lookup` con algo distinto de exactamente un ID de par válido (1) se responde con
  `ERROR 400`. El record **propio** lo recibe todo par que pueda llamar al nodo
  (en modo cerrado solo tras la admisión); los records ajenos solo con el derecho
  `$lookup` (`right("$lookup")` o un `right_prefix` adecuado, 8.3; en caso contrario `ERROR 403`
  y una entrada `forbidden` en el registro de auditoría). El nodo responde con el record almacenado (2). Si no tiene ninguno y el par
  buscado está conectado directamente con él, le pide a este su propio record, lo adopta
  y lo reenvía (**un salto**, nunca más). Para ello solo se consideran conexiones
  en las que ya puede enviar (el respondedor solo después del primer mensaje de
  transporte del iniciador, 4); de lo contrario, la pregunta esperaría hasta el plazo. Sin
  record, el resultado es `[]`. El receptor verifica cada record (2) y toma solo el
  del ID de par buscado.
- `$invite` (desde 0.84, 2, PLANUNG EL9–EL12) solo existe en un nodo con `invite`
  y solo a través de TCP o de un relay; en otro caso, y a través del transporte local,
  `ERROR 404`.
  Mensajes (iguales en todas las implementaciones): `400` `[code, ? back]`, `arguments too
  large` (CBOR de la lista de argumentos de más de 32 bytes, con `back` de más de
  12 288 bytes; se comprueba antes que los tipos), `code must be 16 bytes`,
  `back must be [root-id, token-result]` (desde 0.85; antes
  `back must be a token-result`), `back rejected: <grund>`; cada rechazo, `403` `invite`;
  los frenos, `429` `too many invite attempts`. `back` es el token de vuelta (2, PLANUNG
  EL15, IC1); sin el bit `mutual`, A lo ignora. `token-result` como en `$token` (8.11).
- `$goaway` (desde 0.111, 6.6, PLANUNG VM11) lo procesa un nodo siempre, también antes de la
  admisión y sin comprobación de derechos. Un segundo en la misma conexión lo ignora. Como
  `CALL`, el ID da `ERROR 404`, como todo ID sin un método de ese tipo.
- `$describe` devuelve las descripciones que no forman parte del manifiesto (sección 7),
  p. ej. para una CLI o el Admin. Un nodo PUEDE devolver un mapa vacío.
- **Prefijos del nodo** (0.64): los nombres que empiezan por `admin.` o `node.`
  pertenecen al propio nodo: `admin.` para la administración (11.1), `node.` para funciones
  del nodo que usan los pares autorizados (`node.load.*`, 13.5; `node.nat.*` y
  `node.relay.*`, 13.2–13.4; `node.conn.hold`, 13.1, desde 0.102, ID 82; `node.invite.renew`,
  2, desde 0.86, ID 66; `node.devices.revoke`,
  `node.devices.lost` y `node.invite.gone`, 2, desde 0.94, ID 75–77). Los métodos propios de
  una aplicación NO DEBEN empezar así; las bibliotecas los rechazan al arrancar el
  nodo. Todos los demás nombres, p. ej. `load`, `load.datei` o `nodes.liste`, están libres.
  Un **gateway** que reenvía métodos de otros nodos ofrece sus
  métodos de aplicación bajo el mismo nombre; los `admin.*` y `node.*` de otro
  nodo solo bajo un prefijo propio como `storage-1/node.load.get`, porque bajo el
  nombre a secas siempre responde el propio gateway (p. ej. con su propia carga). Si
  métodos de aplicación del mismo nombre de dos nodos agrupados hacen cosas distintas,
  también los ofrece con prefijo; si hacen lo mismo, bajo un solo nombre y repartidos (13.5).
  **Un nombre no es una prueba de origen** (0.65): cualquier nodo puede ofrecer un método
  `storage-1/node.load.get` o `image.render`. Quién responde solo queda establecido por el
  ID de par (Noise, 4); en qué nodos confía un llamante lo regulan los roots y los tokens
  (8, 8.10). Por eso, en el balanceo de carga, el llamante elige solo entre los proveedores
  que admite: una lista fija, o grupos bajo `must` que acredite un token de un root propio
  (13.5, 0.95).
- Con `$present`, un par presenta más tokens durante una conexión en curso
  (sección 8.7). Las referencias se aplican además de las del HELLO. El nodo no
  responde hasta que ha obtenido y verificado los tokens (resultado `null`). Si alguno es
  válido, después el par ya está admitido (8.10); las llamadas hechas justo después de la
  respuesta ya no se retienen.

### 7.2 Descripciones y esquemas de argumentos

`$describe` devuelve por cada nombre de método:

```
description = {? "desc": tstr, ? "usage": tstr,
                ? "args": schema,     ; siempre una tupla, porque args es un array
                ? "item": schema,     ; items del flujo de salida (kind 2, 3)
                ? "input": schema,    ; items del flujo de entrada (kind 1, 3)
                ? "result": schema,
                ? "idempotent": bool, ; ejecutarlo varias veces no daña (13.1, 13.5)
                ? "needs": needs,   ; must, should, important (13.5)
                ? "timeoutS": 0..86400} ; duración máxima en s, 0 = nunca (4)
```

Un **esquema** es una pequeña descripción CBOR, no un CDDL completo:

```
schema = {"t": typ, ? "opt": bool, ? "min": zahl, ? "max": zahl,
          ? "items": schema, ? "fields": {* tstr => schema}, ? "values": schema,
          ? "elems": [* schema], ? "enum": [* any], ? "desc": tstr,
          ? "media": medientyp / [+ medientyp]}
typ    = "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
       / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id" / "union"
medientyp = tstr   ; RFC 6838 en minúsculas, el subtipo puede ser "*": "image/png", "image/*"
```

- `min`/`max` limitan en `str`, `bytes`, `array` y `map` la longitud, y en los números el
  valor. Un valor de tipo `float` puede llegar como entero (5.4); la comprobación DEBE
  aceptar también enteros para `float`. `items` se aplica a `array`, `fields` a `struct` (mapa
  con claves de cadena fijas), `values` a `map`, `elems` a `tuple` y `union`. `opt` marca un
  campo o elemento como opcional.
- **`union`** (0.62): un valor tiene una de varias formas; `elems` las enumera (p. ej.
  una imagen como bytes o una dirección como texto). Es conforme si es conforme con una de
  las formas sin ninguna infracción; en caso contrario, el motivo es `type` en la posición de
  la unión (sin ruta hacia el interior de una forma). Después se aplica el `enum` de la propia
  unión; `min`/`max` solo se aplican dentro de las formas. Una herramienta deja elegir primero
  la forma.
- **`media`** (0.62, solo en `bytes`): formatos que un método acepta o entrega, como
  tipo de medio o lista de ellos. Es una indicación para herramientas y handlers: el nodo
  no comprueba el contenido (comprobar el formato es asunto del handler). Una herramienta
  DEBERÍA ofrecer solo archivos adecuados y comprobar un archivo antes de enviarlo, por sus
  primeros bytes, o si no por el tipo de medio del sistema o por la extensión.
- **Validación** (normativa, `vectors/schema.json`): el resultado es la **primera
  infracción** con ruta y motivo. En cada posición, el nodo comprueba primero el tipo, luego
  `enum`, luego `min`/`max` y luego los hijos: los arrays y las tuplas por índice, los maps y
  los structs por sus claves en el orden de W5 (5.4, byte a byte según la codificación CBOR),
  y en los structs las claves de `fields` y del valor conjuntamente. Motivos: `type`, `enum`,
  `min`, `max`, `missing` (falta un campo o elemento obligatorio), `unknown` (sobra un campo
  o elemento).
  - `str`: `min`/`max` cuentan bytes UTF-8, no caracteres.
  - `int`/`uint` solo admiten enteros (`-0` es coma flotante, W3), `float` ambos.
    `min`/`max` comparan de forma exacta entre enteros y coma flotante; NaN no cumple ningún
    límite.
  - `struct` es estricto: las claves son solo texto, una clave fuera de `fields` es
    `unknown`. `map` admite claves según W5 (texto o entero); para las claves no hay
    esquema. Quien quiera añadir claves más adelante usa `map`.
  - `tuple`: `opt` solo al final; un elemento más allá de los `elems` es `unknown`.
  - `enum` compara la codificación canónica y PUEDE figurar también junto a otro tipo.
  - Si falta `t` o el tipo es desconocido, ningún valor es conforme (`type`).
- **Comprobar los propios esquemas** (DEBERÍA, `vectors/schema.json`, `wellformed` y
  `describes`): una biblioteca comprueba cada descripción ya al crear el servicio y no lo
  crea si el esquema está roto. Primer error en este orden: no es un map
  (`schema`); `t` falta, no es texto o es desconocido (`t`, ruta `….t`); después las
  claves según W5: desconocida o no permitida para el tipo (`key`; `items` solo en
  `array`, `values` solo en `map`, `fields` solo en `struct`, `elems` solo en `tuple`),
  valor erróneo (`value`: `opt` no es bool, `min`/`max` no es un número, `desc` no es texto,
  `enum` no es un array, `fields` no es un map con claves de texto, `elems` no es un array),
  los hijos de forma recursiva, en la tupla un elemento obligatorio después de uno opcional
  (`opt`; en una unión esta regla no se aplica); por último, `t = "enum"` sin `enum` y
  `t = "union"` sin `elems` o con este vacío (`missing`). `media` solo en `bytes` (si no,
  `key`), como tipo de medio válido o lista no vacía de ellos (si no, `value`). En la
  descripción comprueba `args`, `item`, `input` y `result`; `args` DEBE ser una tupla.
  Mensaje como en 9.3, con la clave como raíz, p. ej. `args.elems[1]: opt`.
- El nodo comprueba ese mismo esquema antes del handler (sección 9.3). Herramientas como el
  Admin generan formularios a partir de él y comprueban conexiones en workflows (sección 12).

## 8. Permisos: tokens Biscuit

Los derechos se presentan como **tokens Biscuit** (Biscuit v3, Datalog) y el nodo llamado los
verifica **localmente y sin conexión**. Ya no hay bases de datos replicadas de grupos o
identidades.

### 8.1 Roles

- **Root**: emite tokens (p. ej., el administrador de una red). En el perfil `classic`, un
  Root es una clave Ed25519; en el perfil `pq`, es un **Root híbrido** compuesto por una clave
  Ed25519 y una clave ML-DSA-65 (sección 8.11). Cada nodo configura una lista de
  Roots de confianza. Su propia clave forma parte de ella implícitamente; en el perfil `pq`,
  un nodo deriva además para ello una clave ML-DSA-65 de su seed
  (`ξ = HKDF(seed, "alligator/2 mldsa", 32 Byte)`, FIPS 204 `KeyGen_internal(ξ)`).
  Un Root de la lista PUEDE tener un **ámbito** (prefijos de métodos y grupos, 8.12);
  sin ámbito puede conceder todos los derechos. La clave propia nunca tiene ámbito.
- **Holder**: el par para el que se emite un token (su peer ID).
- **Authorizer**: el nodo llamado. Verifica cada `CALL` y cada `NOTIFY`.
- **Solo hay derechos a través de tokens.** No existe ninguna lista de pares con acceso total
  sin token («Friends»). Quien quiera permitir todo a un par, p. ej. a un dispositivo
  propio, emite con su propia clave como Root un token con `right_prefix("")`
  y caducidad. Así, también para él rigen la caducidad, la revocación y el sello PQ.
- **Excepción: acceso local.** Las llamadas a través del transporte local (11.1) están
  permitidas sin token. Es una regla fija del nodo, no una lista configurable.

### 8.2 Perfil

- Las firmas Biscuit DEBEN ser Ed25519. Biscuit no dispone de firmas PQ; la
  protección PQ la proporciona el sello (sección 8.11).
- Los tokens DEBEN usar únicamente elementos del lenguaje de **Datalog v3.0** (versión de
  bloque 3): facts, rules, `check if`, strings, integers, bytes (`hex:`), valores de fecha,
  `.starts_with()` y `.contains()`. Así se mantiene la máxima compatibilidad con todas las
  bibliotecas Biscuit. `check all` (desde v3.1), `reject if` (desde v3.3) y
  los bloques de terceros (desde v3.2) están previstos para una versión posterior.
  Los literales de bytes se escriben en minúsculas (`hex:ed01…`).
- **Escrito así, un token se mantiene en v3.0**: de lo contrario, los parsers de Rust y JS
  eligen elementos del lenguaje de v3.1 o v3.3.

  | en lugar de | así |
  |---|---|
  | `$a == $b` (v3.3) | `$a === $b` |
  | `$a != $b`, `$a !== $b` (v3.1, v3.3) | `!($a === $b)` |
  | `["a", "b"]` (array, v3.3) | `{"a", "b"}` (conjunto) |
  | `A \|\| B` (v3.3) | `A or B` entre dos consultas de un check |
- Un Authorizer DEBE rechazar los tokens que contengan un bloque con una versión distinta
  de 3. Las bibliotecas para Rust y JS pueden leer versiones más recientes; la de Go,
  no. Sin esta regla, el mismo token se decidiría de forma distinta según el lenguaje.
  Se comprueba el campo `version` de cada bloque en el Protobuf, por el propio nodo y no a
  través del parser de Datalog: Rust y JS escriben, p. ej., un bloque con `!=` como
  versión 6.
  **La versión por sí sola no basta**: Rust y JS escriben `["a", "b"]` como array
  (campo de término 9, v3.3) en un bloque con versión 3. Por eso se comprueban además
  todos los campos (lista de permitidos más abajo).
- **Verificación previa** (antes de la biblioteca, igual en todas las implementaciones): un
  token se ignora si ocupa más de 4 KB, tiene más de 8 bloques, algún bloque no tiene la
  versión 3 o algún campo Protobuf no pertenece a Datalog v3.0 (límites en 9.2).
  Solo entonces la biblioteca Biscuit ve el token y verifica las firmas.
  La lista de permitidos corresponde al esquema de `biscuit-go` v2.2.3. Los varints tienen
  como máximo 10 bytes (los enteros negativos necesitan los 10):

  | Mensaje | Campos permitidos (número, tipo) |
  |---|---|
  | Biscuit | 1 `rootKeyId` (Varint), 2 `authority` y 3 `blocks` (SignedBlock), 4 `proof` (Bytes) |
  | SignedBlock | 1 `block` (Block), 2 `nextKey` (PublicKey), 3 `signature` (Bytes) |
  | PublicKey | 1 `algorithm` (Varint, solo 0 = Ed25519), 2 `key` (Bytes) |
  | Block | 1 `symbols`, 2 `context` (Bytes), 3 `version` (Varint), 4 facts (Fact), 5 rules (Rule), 6 checks (Check) |
  | Fact | 1 predicado (Predicate) |
  | Rule | 1 cabeza y 2 cuerpo (Predicate), 3 expresiones (Expression) |
  | Check | 1 consultas (Rule) |
  | Predicate | 1 nombre (Varint), 2 términos (Term) |
  | Term, **exactamente un campo** | 1 variable, 2 integer, 3 string, 4 fecha, 6 bool (Varint), 5 bytes (Bytes), 7 conjunto (Set) |
  | Set | 1 elementos (Term sin el campo 7); no vacío, todos con el mismo número de campo |
  | Expression | 1 operaciones (Op) |
  | Op, **exactamente un campo** | 1 valor (Term), 2 unaria, 3 binaria |
  | unaria, binaria | 1 clase (Varint): unaria 0–2, binaria 0–16 |

  Un campo que no figure en la lista, un valor demasiado grande para `algorithm` o para una
  clase, un conjunto vacío o un conjunto con tipos mezclados: error `token-version`.
  Un campo con un wire type incorrecto, o un término o una op sin exactamente un campo:
  `token-format`. Motivo: Protobuf omite en silencio los campos desconocidos. `biscuit-go`
  leería así un `check all` (v3.1, campo `kind` en el check) como `check if` y pasaría por
  alto las firmas de terceros (campo 4 en SignedBlock); rechaza los conjuntos vacíos o
  mezclados, biscuit-auth no.
- Quien emita o restrinja tokens DEBE aplicar después la misma verificación al resultado,
  porque no todos los parsers rechazan ya al escribir los elementos del lenguaje
  posteriores a v3.0.
- Los tokens se transmiten en binario (Protobuf), no en base64.

### 8.3 Vocabulario

**Facts en el bloque authority** (emitidos por el Root; solo estos conceden derechos):

| Fact                       | Significado                                            |
|----------------------------|--------------------------------------------------------|
| `holder(hex:…)`            | **Obligatorio.** Peer ID (34 o 68 bytes, sección 1) al que está vinculado el token |
| `right("echo")`            | permite exactamente este método                        |
| `right_prefix("contacts.")` | permite todos los métodos con este prefijo (`""` = todos) |
| `group("admins")`          | pertenencia a un grupo (derechos, véase 8.4)           |

Caducidad como check en el bloque authority:
`check if time($t), $t < 2027-06-30T00:00:00Z;`

Los tokens DEBERÍAN tener una validez máxima de 90 días (sección 8.8). Los nodos DEBEN tener un
reloj sincronizado. Quien emita tokens DEBERÍA dejar al inicio de la validez un margen de
al menos 5 min. El Authorizer asigna a `time` su propia hora sin corrección
(para la protección del reloj, véase la sección 9.5).

**Facts que el Authorizer establece para cada llamada:**

| Fact                  | Contenido                                                    |
|-----------------------|--------------------------------------------------------------|
| `peer(hex:…)`         | peer ID del llamante, autenticado mediante Noise             |
| `node(hex:…)`         | peer ID propio                                               |
| `method("…")`         | nombre del método                                            |
| `kind(n)`             | kind del método (0–4)                                        |
| `time(…)`             | hora actual en segundos enteros, UTC (`2027-01-01T00:00:00Z`) |
| `arg(i, v)`           | argumento i-ésimo (i < 16), si se puede representar (abajo)  |
| `group_right(g, m)`, `group_prefix(g, p)` | derechos de grupo locales (véase 8.4)    |

**Representación de los argumentos**: solo los primeros 16 argumentos se convierten en facts
`arg`, y solo estos valores (5.4):

| Valor | Fact | en otro caso, ningún fact |
|---|---|---|
| `int` | integer | −2⁶³ (por precaución: no todos los parsers leen igual el literal) y valores fuera de 64 bits |
| `bool` | `true` / `false` | – |
| `bytes` | `hex:…` | – |
| `str` | `"…"` | más de 1024 bytes en UTF-8, o con `"`, `\`, U+0000–U+001F o U+007F (los strings de Datalog no tienen escapes y los parsers difieren en esto) |
| `float`, `null`, array, map | – | siempre |

Un argumento sin fact no es un error; un check que lo necesite no se cumple en ese caso.
Un nombre de método que no se ajuste a las reglas para nombres que figuran abajo (tampoco el
vacío) no genera ningún fact: la llamada no está permitida.

**Nombres en los tokens**: los strings de `right`, `right_prefix`, `group` y de las
restricciones (8.6) se componen únicamente de letras ASCII, dígitos y `_ . : / -` y
tienen como máximo 128 bytes de longitud (`right_prefix("")` está permitido). La única
excepción es el nombre `$lookup` (7.1, desde 0.100): puede figurar en `right` y en las
restricciones, y una llamada a `$lookup` da los facts con `method("$lookup")`. «Letra»
significa aquí expresamente ASCII: las clases Unicode de los lenguajes difieren (Rust, con
`is_alphabetic`, cuenta caracteres distintos que `\p{L}` en JS y Go), y cada runtime incluye
una versión distinta de Unicode. Quien emita tokens DEBE
rechazar otros nombres en lugar de escaparlos; así ningún nombre puede alterar el texto
Datalog. Las herramientas DEBERÍAN componer ellas mismas el texto Datalog y no usar los
placeholders de la biblioteca (`biscuit-wasm` 0.7.0 aborta con un WASM panic con bytes y
fechas, A.5).

Los tokens NO DEBERÍAN contener nombres reales, direcciones de correo electrónico ni otros
identificadores directos de personas (14.4). Los nombres de grupos y derechos describen
roles, no personas.

Los facts de los bloques de atenuación **no** conceden derechos, porque las políticas del
Authorizer, por defecto, solo confían en el bloque authority y en el propio Authorizer.
Los bloques de atenuación solo pueden restringir (con `check if`).

### 8.4 Grupos

La asignación «grupo → métodos» reside **localmente en el nodo**. El token solo acredita
la pertenencia. Si cambian los derechos de un grupo, no es necesario volver a emitir
ningún token.

Los derechos de grupo se encuentran en un archivo `access.datalog` (11.4). Contiene
únicamente facts de estos dos tipos y comentarios:

```
access    = *(empty / comment / fact)
fact      = ("group_right" / "group_prefix") "(" string "," string ")" ";"
string    = DQUOTE name DQUOTE           ; name como en 8.3, sin escapes
comment   = "//" hasta el fin de línea   ; espacio en blanco: espacio, tab, CR, LF
```

- En `group_right`, y como grupo, el nombre no está vacío; `group_prefix("g", "")`
  concede al grupo todos los métodos.
- No se permiten rules, checks, políticas ni otros facts. Un nodo lee el
  archivo con un pequeño parser propio, no con el parser de la biblioteca Biscuit,
  para que todas las implementaciones lo entiendan igual, y entrega al Authorizer un
  texto canónico (un fact por línea, `group_right("g", "m");`).
- Como máximo 10 000 facts. Un error indica la línea; en ese caso, el nodo no arranca.
- **Un nombre, un significado** (0.95): un nombre de grupo significa lo mismo en toda la red:
  en el token, la pertenencia (8.3); aquí, los derechos del grupo; en la demanda de una
  llamada distribuida, la selección (13.5). Si un nodo tiene `group_right("zone:ch", …)`,
  todo token con `group("zone:ch")` obtiene allí esos derechos. Por eso, los grupos que solo
  describen dónde está un nodo o para qué cuenta (zonas) no reciben aquí
  ningún derecho; su pertenencia conviene consignarla en un token propio y reducido
  (solo `holder`, `group`, caducidad), separado de los tokens con derechos. Una
  organización como grupo puede tener a la vez derechos.
- Los tokens de un Root con ámbito acreditan únicamente los grupos de su ámbito, tanto para
  los derechos de aquí (nunca para `admin.*`) como para la prueba de 13.5 (8.12,
  desde 0.96).

### 8.5 Políticas del Authorizer (normativo)

```
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;
```

- `holder($p)` vincula el token al par. De lo contrario, un Biscuit es un token al portador:
  quien lo copiara podría usarlo. Como Noise autentica al par, un token
  robado no sirve de nada sin la clave privada correspondiente.
- Todos los `check if` del token (caducidad, restricciones) DEBEN cumplirse.
- Si un par tiene varios tokens, cada uno se verifica por separado. La llamada está
  permitida en cuanto uno conduce a `allow`. Sin token no se permite ninguna llamada, salvo
  a través del transporte local (8.1).
- Para los métodos del protocolo rige la columna «Permiso» de la sección 7.1.
- Para los tokens de un Root con ámbito, el Authorizer verifica primero en código el método
  y después los evalúa con políticas propias (8.12).
- Un `CALL` no permitido se responde con `ERROR 403`; un `NOTIFY` no permitido se
  descarta en silencio.
- Los tokens están vinculados al par, no a una conexión: los tokens de todas las
  conexiones de un par cuentan conjuntamente (como máximo 8, 9.2). Se eliminan cuando
  se cierra la última conexión del par (permanecen en la caché de tokens de 8.7).
- Un Authorizer PUEDE almacenar en caché la decisión por (par, método) durante un máximo de
  60 s. Por ello, un token caducado puede seguir surtiendo efecto hasta 60 s más;
  esto se asume deliberadamente. Una revocación, en cambio, surte efecto de inmediato.
- No se almacenan en caché:
  - Las decisiones para un par en el que algún bloque de cualquiera de sus tokens use el
    predicado `arg`. Esto se comprueba estáticamente una sola vez al cargar el token
    (símbolos de los bloques, campo 1 del bloque).
  - Las denegaciones en las que se haya alcanzado un límite de ejecución (9.2). Qué límite
    actúa primero depende de la biblioteca y de la carga (`biscuit-go` cuenta los facts solo
    después de una iteración completa y por eso tiende a llegar antes al límite de tiempo);
    de lo contrario, un resultado fortuito regiría durante 60 s.
- Un token nuevo (HELLO, `$present`) vacía la caché para el par; una revocación nueva,
  toda la caché. La caché tiene un límite superior fijo (10 000 entradas).
- La evaluación DEBE estar acotada (sección 9.2: bloques, facts, iteraciones, tiempo).
  Si la evaluación de un token alcanza un límite, este no concede ningún derecho para
  esta llamada.

**Roots con ámbito**: 8.12.

### 8.6 Restricción por el Holder (atenuación)

Un Holder puede restringir aún más su token sin conexión, p. ej. para un proceso que
solo necesita acceso de lectura:

```
check if method($m), {"echo", "lb.addrs"}.contains($m)
      or method("contacts.put"), arg(0, $k), {hex:…, hex:…}.contains($k);
check if time($t), $t < 2026-12-21T00:00:00Z;
```

Varios `check if` se aplican todos a la vez. Las alternativas se escriben con `or` dentro
de un mismo check. En el ejemplo están permitidos `echo` y `lb.addrs`, además de
`contacts.put` con una de las dos claves, y todo ello solo hasta el 21.12.2026.
Los conjuntos se escriben con `{…}`, no con `[…]` (8.2).

El token permanece vinculado al mismo Holder. No está prevista la **cesión a otra
clave**: los tokens nuevos los emite un Root. La delegación en varios niveles
(Holder A → par B) mediante bloques de terceros firmados por A está planificada para una
versión posterior.

### 8.7 Transmisión y almacenamiento en caché

- `token-ref = BLAKE2s-256(token-bytes)[0..16]`
- El HELLO contiene únicamente `token-ref`s, no los tokens en sí. Un par puede
  entregar más tokens durante la conexión con `$present` (sección 7.1).
- **Ambos lados presentan** (0.95): un nodo pone las referencias de sus propios tokens
  (`held/`, 11.4) como iniciador en el HELLO_I y como respondedor en el HELLO_R, de nuevo en
  cada conexión; un token que se añada con `admin.tokens.put` lo presenta en las conexiones
  abiertas con `$present` (11.1), allí donde forme parte de la selección (punto siguiente).
  Así, el iniciador también puede verificar los tokens del respondedor,
  p. ej. los grupos de un proveedor en el balanceo de carga (13.5).
- **Selección por par** (desde 0.97, PLANUNG EL26): un nodo nombra a un par
  P únicamente aquellos de sus propios tokens que pueden valer ante P: primero los de una
  invitación cuyo nodo invitante o uno de los dispositivos propios de este sea P
  (`held/<ref>.from`, 11.4, sin los notificados como `lost`), después los que no tienen
  `.from`; uno cuyo `.from` solo nombre otros nodos, nunca. Como máximo 8, que son los
  `token-ref`s que caben en el HELLO a partir del nivel de metadatos 1
  (4). La misma selección rige para HELLO_I, para HELLO_R (en cuanto HELLO_I indica el peer ID),
  para `$token` y para la presentación con `$present`; a la conexión propia con un relay
  le corresponde la selección para el relay. De lo contrario, un nodo con más de 8 tokens ya
  no podría elegir, y cada par conocería las referencias de todos sus tokens.
- Hasta que los tokens del HELLO se hayan cargado o rechazado, el nodo retiene los CALL
  (excepto `$token` y `$present`), en ambos modos y como máximo hasta el plazo
  de admisión (8.10). De lo contrario, el azar decidiría si una llamada que solo un token así
  permite recibe `403`. Los NOTIFY no se retienen.
- Si el Authorizer no conoce una referencia, llama en el par a `$token(token-ref)`.
  DEBE verificar el hash y DEBERÍA almacenar de forma permanente el token (con el sello) bajo
  su referencia. El hash abarca únicamente `token-bytes`.
- Así, a partir de la segunda conexión, los derechos cuestan solo 17 bytes por token.
- Un Authorizer DEBE comprobar los límites de tamaño antes de deserializar un token y
  verificar las firmas solo después (verificación previa en 8.2, límites en la sección 9.2).
- Al presentarse un token, el Authorizer comprueba en este orden: verificación previa (8.2),
  si ya existe (mismo `token-ref`), número de tokens del par (9.2), firma de un
  Root de confianza, revocación (8.8), en el perfil `pq` el sello (8.11) y, por último,
  si `holder` en el bloque authority contiene el peer ID de quien lo presenta. Un token de
  otro par no cuenta (no ocupa ninguna plaza y no otorga admisión). El nodo lee el Holder
  del Protobuf sin evaluación: facts `holder` con exactamente un término
  `bytes` en el bloque authority.
- Del HELLO y de `$present`, el nodo obtiene como máximo `tokensPerPeer` referencias
  (9.2), si quiere en paralelo; omite las referencias que no tengan 16 bytes de longitud. Si
  falla un token concreto (`ERROR 404`, hash incorrecto, rechazado), solo ese no cuenta.
- Solo se almacenan los tokens que hayan superado todas las comprobaciones al presentarse. El
  almacén no es de confianza: un token del almacén se vuelve a verificar por completo en cada
  presentación (Root, revocación, sello, Holder). Formato en
  disco en 11.4. Las cachés de tokens y de manifiestos tienen un límite superior fijo y
  desalojan las entradas usadas menos recientemente (sección 9.2).

### 8.8 Revocación

- Cada bloque tiene un **ID de revocación**: su firma (Ed25519, 64 bytes).
- Un Root publica las revocaciones como una lista que solo crece. Cada entrada está firmada,
  con `external_aad = "alligator/2 revoke"` (no se transmite):
  - Perfil `classic`: `COSE_Sign1 { payload: [root-id, seq: uint, revocation-id, until:
    uint] }`, Ed25519.
  - Perfil `pq`: `COSE_Sign` con **dos** firmas sobre la misma payload, Ed25519
    y ML-DSA-65. Ambas DEBEN ser válidas. Una entrada ocupa unos 3,5 KB y
    se transmite solo una vez por nodo.
  - Header: el protected header de cada firma contiene solo el algoritmo, `{1: -8}`
    (EdDSA) o `{1: -49}` (ML-DSA-65); los unprotected headers y el protected header
    del propio `COSE_Sign` están vacíos. La firma Ed25519 va en primer lugar. ML-DSA-65
    firma la `Sig_structure` de la RFC 9052 sin contexto propio. Nota: −49 procede
    de draft-ietf-cose-dilithium y se adaptará si la IANA asigna otro
    número.
  Los nodos obtienen las entradas nuevas de forma incremental mediante
  `$revocations(root-id, since)`.
- **Verificación** (DEBE, `vectors/revocation.json`): la payload es exactamente `[bstr, uint,
  bstr .size 64, uint]`, codificada de forma determinista (al recodificarla es idéntica byte
  a byte; un `seq` como número de coma flotante no es válido), `seq` y `until` como máximo
  2^53−1, y su `root-id` es el Root configurado. La firma Ed25519 se verifica según la regla
  de 1. El unprotected header es un map vacío, los
  protected headers son exactamente `a1 01 27` o `a1 01 38 30`. En el perfil `pq`, el
  protected header del `COSE_Sign` es un `bstr` vacío, hay exactamente dos firmas en
  el orden Ed25519, ML-DSA-65, y la clave ML-DSA concuerda con el hash del
  Root ID. Un nodo sin ML-DSA-65 DEBE tratar como no válidas las entradas del perfil
  `pq`.
- **Resultados** al incorporar una entrada: `ok` (nueva, almacenada, el
  ID de revocación pasa al Authorizer), `known` (`seq` ya presente), `expired`
  (`until` ya pasado: no se almacena, pero eleva el `seq` conocido más alto), `root` (Root
  no configurado), `invalid`.
- `until` es la caducidad más tardía del token revocado (tiempo Unix en segundos). Después,
  el token deja de ser válido de todos modos, y cada nodo DEBERÍA borrar la entrada (14.3).
  Así la lista no crece para siempre. El Root DEBE fijar `until` al menos en la caducidad del
  token; de lo contrario, este volvería a ser válido tras el borrado. Para un token sin
  caducidad fija `until = 0`; esas entradas no se borran nunca. Las herramientas DEBERÍAN tomar
  `until` de la caducidad del bloque authority (las restricciones solo pueden
  acortarla) y poner `0` si no conocen el token, sino únicamente el
  ID de revocación.
- `seq` DEBE comenzar en 1 para cada Root y aumentar exactamente en 1. Un nodo descarta una
  entrada cuyo `seq` ya conoce. Recuerda para cada Root el `seq` **sin huecos**:
  el más alto hasta el cual conoce todos los `seq`; las entradas caducadas (`expired`) y
  las borradas tras `until` cuentan como conocidas. Si el `seq` 7 llega antes que el 6
  (p. ej., a través de `admin.revocations.put`), el `seq` sin huecos se queda en 5 hasta que
  llegue el 6.
- Si un token contiene un ID revocado, no es válido. La revocación de un bloque de
  atenuación posterior afecta solo a la copia restringida.
- Si el almacén borra una entrada tras `until`, el Authorizer olvida también su
  ID de revocación (el token ha caducado de todos modos). Así, el conjunto de
  ID revocados tampoco crece para siempre.
- `$revocations` está siempre permitido, sin ningún derecho en el token, porque las entradas
  son públicas y están firmadas. En el modo cerrado, el nodo responde a la consulta
  solo después de la admisión (8.10). Un nodo PUEDE limitar la consulta por par.
- Respuesta: todas las entradas almacenadas con `seq > since`, en orden ascendente, como
  items; el resultado es el `seq` conocido más alto. Si el nodo no conoce el Root, responde
  sin items con `null` (no 404, el método existe). Así, quien pregunta ve
  que debe preguntar a otro par.
- Un nodo DEBERÍA consultar, para cada Root configurado, al menos cada 15 min las entradas
  nuevas a un par que también conozca ese Root, y reenviarlas a los pares
  que se las pidan. El intervalo se aplica **por Root, no por
  conexión**: si la última consulta por cualquier conexión es más reciente, no vuelve a
  preguntar. Se pregunta a partir del `seq` sin huecos (`since`), de modo que las entradas
  que faltan llegan después. Un resultado `null` o un
  error no cuentan como consulta (otra conexión puede preguntar enseguida);
  `ERROR 404` sí. Una consulta acepta como máximo 10 000 entradas (9.2).
- Un nodo puede retener revocaciones. Por eso, la revocación es un complemento,
  no un sustituto de los periodos de validez cortos: los tokens DEBERÍAN ser válidos como máximo 90 días.

### 8.9 Ejemplo

Un Root emite un token para el par A:

```
// Bloque authority, firmado por el Root
holder(hex:ed017a3f…c901);
group("admins");
right("echo");
check if time($t), $t < 2027-06-30T00:00:00Z;
```

El nodo N configura localmente:

```
group_prefix("admins", "contacts.");
group_right("admins", "lb.addrs");
```

A llama a `contacts.put` en N. N establece entonces `peer(hex:ed017a3f…c901)`,
`method("contacts.put")` y `time(…)`. Se aplica la 4.ª política: A tiene `holder` y
`group("admins")`, y `"contacts.put"` comienza por `"contacts."`. El check de caducidad se
cumple, así que la llamada está **permitida**.

### 8.10 Modo cerrado (predeterminado)

En el modo cerrado, un nodo responde únicamente a los pares que ha **admitido**.
Esto impide que cualquiera que conozca la `appKey` pueda espiar el manifiesto y las
descripciones.

- Un par queda admitido si está conectado a través del transporte local (de inmediato,
  sin token y sin plazo, 11.1), si es un dispositivo propio no perdido o
  un nodo invitante o uno de sus dispositivos de `held/<ref>.from` (desde 0.94,
  2, PLANUNG IG9; sin derechos, para que sus mensajes lleguen) o
  si presenta al menos un token que
  esté firmado por un Root de confianza, contenga en el bloque authority `holder` con
  su peer ID y no esté revocado (se comprueba al presentarlo, 8.7). La caducidad y las
  restricciones las sigue comprobando el Authorizer en cada llamada. Esto vale también para
  los Roots con ámbito, incluso con listas vacías (8.12): la admisión es cuestión de la firma.
- Con el primer mensaje de transporte válido del par, el nodo obtiene los tokens
  desconocidos con `$token`. Aquí rige el bloqueo de envío del respondedor (sección 4). Si
  todos los tokens están en la caché, la admisión se decide de inmediato y no cuesta nada.
- Hasta la admisión, el nodo responde únicamente a `$token`, `$present` y (con `invite`, desde
  0.84) `$invite`. Las demás llamadas, también `$revocations`, las retiene. Si el par no está
  admitido tras el plazo (`admissionS` en 11.4, por defecto 10 s), el nodo cierra la conexión
  (medido en el nodo desde el final del handshake; en el par se suma el tiempo de
  tránsito). Al expirar el plazo, comprueba
  una vez más, porque entretanto puede haber llegado un token por otra
  conexión. El plazo solo rige hasta la admisión: para un par admitido ya no hace
  nada; a partir de entonces decide cada llamada.
- **Canje** (desde 0.84, PLANUNG EL12, IE6): mientras un `$invite` del par esté en curso,
  el plazo queda suspendido, como máximo 120 s desde el inicio de la llamada; después
  continúa con el tiempo restante. Si hay varios en curso, queda suspendido hasta que termine
  el último. Si el canje tiene éxito, el nuevo token se considera presentado y el par queda
  admitido antes de que el plazo continúe.
- Si se revoca un token (8.8), el Authorizer lo elimina de inmediato, para todas las
  conexiones. La conexión permanece abierta y el par sigue admitido; toda llamada que
  solo permitiera este token recibe `ERROR 403`. El par puede presentar un nuevo token con
  `$present`. Una nueva conexión solo con este token ya no
  se admite.
- Un par que solo presente tokens revocados o tokens de Roots desconocidos no queda nunca
  admitido. Tras el plazo, el nodo cierra la conexión; sus llamadas retenidas
  terminan en el par con el código local 502 (conexión perdida, 6.4), no con `403`.
  Así no llega a saber si el nodo conoce su token.
- **Conexiones propias** (desde 0.76): si el nodo ha establecido él mismo la conexión
  (iniciador de Noise, p. ej. hacia su relay, un auxiliar de alcanzabilidad o un
  servicio al que llama), no la cierra tras el plazo. El par no
  admitido recibe `ERROR 403` a las llamadas retenidas y posteriores hasta que presente con
  `$present` un token; `$token`, `$present` y `$ping` siguen funcionando. Con ello no se
  añade ningún derecho. Encontrado en 4b.6: de lo contrario, un nodo en modo cerrado corta a
  los 10 s su reserva en un relay que no tenga ningún token con él.
- Las llamadas retenidas cuentan para las llamadas entrantes abiertas (6.5, en caso
  contrario `ERROR 429`) y para la regla de que un ID no puede estar activo dos veces (5.1).
  Tras la admisión, el nodo las procesa en el orden de llegada. Un
  `NOTIFY` anterior a la admisión lo descarta en silencio, igual que todo `NOTIFY` que el
  Authorizer rechace (8.5).
- **Se admite al par, no a la conexión**: los tokens rigen por par (8.5).
  Mientras haya abierta una conexión con sus tokens, toda conexión adicional
  del mismo par queda admitida de inmediato, incluso sin referencias en el HELLO. Con la
  última conexión se eliminan sus tokens.
- El modo se aplica en ambas direcciones: el iniciador también puede obtener los
  tokens del respondedor a partir del HELLO_R y verificar sus llamadas (p. ej., callbacks).
- El **modo abierto**, en el que cualquiera con la `appKey` puede llamar a `$manifest` y
  `$describe`, DEBE activarse expresamente. Los métodos de aplicación los verifica el
  Authorizer igual en ambos modos.

### 8.11 Roots híbridos y sello PQ (perfil `pq`)

Si el handshake protegiera contra ordenadores cuánticos pero el Root no, un
atacante simplemente calcularía la clave Ed25519 del Root y se emitiría un token para su
propio peer ID. Por eso, los Roots en el perfil `pq` son híbridos.

- **Root ID** (68 bytes) = `0x82 0x80 0xC0 0x01` (varint, multicodec `0x300002`,
  uso privado) ‖ clave pública Ed25519 ‖
  BLAKE2s-256(clave pública ML-DSA-65). La lista de Roots de un nodo contiene Root IDs.
- **Sello**: el Root firma además cada token con ML-DSA-65 (FIPS 204, variante
  pura, con contexto):

  ```
  seal = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator/2 seal")
  ```

  `revocation-id-0` es la firma Ed25519 del bloque authority (sección 8.8). Vincula
  todo el contenido del bloque authority, incluida la siguiente clave. Construir otro
  bloque con la misma firma significaría romper SHA-512 (reducido a 252 bits).
  Eso no lo consigue ni siquiera un ordenador cuántico. Como la firma es un campo
  fijo, el sello no depende de cómo una biblioteca serialice el token.
- `$token` devuelve `[token-bytes, seal, root-pq-key]`. `root-pq-key` es la clave pública
  ML-DSA-65 del Root (1952 bytes); el receptor la comprueba contra el hash del
  Root ID y la almacena.
- Un Authorizer en el perfil `pq` DEBE exigir un sello válido para cada token.
  Si falta o no es válido, el token no concede ningún derecho.
- Un Root del perfil `classic` no puede emitir un sello. Por eso, un nodo en el perfil
  `pq` DEBE rechazarlo ya al configurarlo (configuración 11.4,
  `admin.roots.add`) en lugar de mantenerlo en silencio. Un Root híbrido vale también en el
  perfil `classic`; allí solo cuenta su parte Ed25519.
- Coste: sello de 3309 bytes, una vez por token y nodo, después en la caché. En el handshake
  y en las llamadas: 0 bytes.
- Los bloques de atenuación no necesitan sello, porque solo pueden restringir. Una
  restricción no modifica el bloque 0; por eso, el sello sigue siendo válido y se transmite
  con la copia restringida.
- **Riesgo residual**: los bloques de atenuación están encadenados con Ed25519. Quien posea
  una copia restringida *y* tenga un ordenador cuántico podría eliminar las restricciones.
  Pero para ello necesitaría también la clave del Holder, pues el token está vinculado al
  peer ID de este. Por tanto, las copias restringidas solo deberían entregarse a procesos en
  los que el Holder ya confíe de todos modos.
- Los registros de direcciones siguen con Ed25519: un registro falsificado solo puede dirigir
  a una dirección errónea, donde fracasa la autenticación PQ (sección 4.1). Eso es un DoS,
  no una intrusión.

### 8.12 Ámbito por Root (desde 0.96)

Un nodo PUEDE asignar a un Root en el que confía un **ámbito**: qué métodos
permiten directamente sus tokens y qué grupos acreditan. Así, un
centro de datos puede habilitar solo `compute.*` y acreditar sus servidores como `zone:ch`;
un socio, solo a miembros de `org:partner`. El ámbito es puramente local: tokens, protocolo
y versión del protocolo quedan como están, y distintos nodos pueden limitar el mismo Root
de formas distintas. Desde 0.96 quedan así unificados también los Roots con ámbito de 0.82
(el Root de invitación y los Roots de dispositivos propios, 2) (PLANUNG ZB1).

- **Forma** (11.4): una entrada de `roots` es un Root ID en forma de texto (sin ámbito)
  o `{"id": root-id, "scope": {"prefixes": [* name], "groups": [* name]}}`. Un objeto
  sin `scope` (o con `null`) significa sin ámbito. En la configuración validada
  (`admin.config.get`, reescritura), un Root sin ámbito figura siempre como texto; uno
  con ámbito, siempre como objeto con ambas listas.
- **Lista de permitidos**: `prefixes` son prefijos de métodos como en `right_prefix` (`""` =
  todos los métodos); solo limitan los derechos **directos** de `right` y `right_prefix`.
  `groups` son nombres de grupo completos: los tokens del Root solo pueden acreditar estas
  pertenencias, y los derechos que `access.datalog` da a estos grupos (8.4) se aplican a
  todos los métodos salvo `admin.*`. Si una lista falta o está vacía, en ese aspecto no
  se permite nada: `{"prefixes": [], "groups": ["chat"]}` da derechos solo a través del grupo
  `chat` (así figuran el Root de invitación, con el que también se emiten contratokens, y
  los Roots de dispositivos propios, cada uno con los grupos de `invite.groups`),
  `{"groups": ["org:partner"]}` sin entrada para
  `org:partner` en `access.datalog` solo acredita la pertenencia. Como máximo 32
  entradas por lista; los prefijos son nombres según 8.3, `""` permitido (`node check`
  advierte entonces), los grupos no vacíos.
- **Reglas en código**: antes de que el Authorizer evalúe un token de un Root con ámbito,
  decide en código qué reglas rigen para el método: las directas, si comienza por
  un prefijo del ámbito, y en `admin.*` solo con un prefijo que a su vez comience por
  `admin.` (`""` no cuenta ahí); las de grupos, si no comienza por `admin.`
  y el ámbito tiene grupos. Si no rige ninguna, el token se omite para esta llamada.
  Esto se aplica a todos los métodos, también `$lookup`, `node.*` y `node.load.*`.
  Ningún fact del token puede influir en esta decisión.
- **Grupos en la política**: en lugar de las políticas de 8.5, para estos tokens rige una
  variante en la que cada grupo del ámbito figura como constante, por cada grupo:

  ```
  allow if peer($p), holder($p), method($m), group("org:partner"), group_right("org:partner", $m);
  allow if peer($p), holder($p), method($m), group("org:partner"), group_prefix("org:partner", $x), $m.starts_with($x);
  ```

  además, si rigen las reglas directas, las dos reglas para `right` y `right_prefix`
  de 8.5, y `deny if true;`. Si no rigen las reglas de grupos, se omiten. No mediante
  facts como `allowed_group(…)` o `scope_group(…)`: los facts del bloque authority actúan
  como los del Authorizer, y un Root limitado podría escribirlos él mismo en el token; una
  constante en la política no la puede cambiar ningún token. El Authorizer genera las tres
  variantes (directa, grupos, ambas) una vez por Root y las conserva hasta que cambie el
  ámbito o `access.datalog`.
- **Protección contra la toma de control**: los tokens de un Root con ámbito **nunca**
  permiten `admin.roots.*` ni `admin.config.set` (11.1), tampoco con `adminRemote` y un
  prefijo adecuado; de lo contrario, el Root podría quitarse sus propios límites mediante
  `admin.roots.scope`. A través de grupos nunca permiten `admin.*`, aunque `access.datalog`
  asigne un grupo allí; los demás `admin.*`, solo directamente con un prefijo que comience
  por `admin.`.
- **Admisión, revocación**: sin cambios (8.8, 8.10, 8.11); un token de un Root con
  ámbito admite al par aunque no permita ningún método. La clave propia
  no figura en `roots` y nunca tiene ámbito.
- **Efecto inmediato**: si cambia un ámbito (API de administración o reinicio), el
  Authorizer vacía la caché de decisiones (8.5) y la caché de los grupos (13.5);
  los tokens cargados permanecen cargados.
- **Prueba de grupos** (13.5): de cada token solo cuentan los grupos del ámbito
  de su Root; después actúa `trustGroupsFrom` como hasta ahora. Los Roots de socios y de
  organizaciones conviene registrarlos con ámbito en lugar de con
  `trustGroupsFrom`.
- **Protección de datos**: el ámbito permanece en el nodo. No va en ningún HELLO, ningún
  record ni ninguna respuesta a pares, solo en la API de administración; menciona prefijos y
  nombres de grupo, ninguna persona.
- **Los nodos antiguos** leen un objeto con `scope` en `roots` como un error (`type` antes de
  0.82, `unknown` de 0.82 a 0.95) y no arrancan; así, nunca funcionan sin el límite.
  Quien vuelva a una versión anterior elimina antes los ámbitos.

Ejemplo (nodo de una clínica):

```json
"roots": [
  "ed01…eigener",
  {"id": "ed01…rz", "scope": {"prefixes": ["compute."], "groups": ["zone:ch"]}},
  {"id": "ed01…partner", "scope": {"prefixes": [], "groups": ["org:partner"]}}
]
```

Un token del centro de datos con `right_prefix("")` permite directamente solo `compute.*`; un
token del socio con `group("admins")` no aporta nada; con `group("zone:ch")` no acredita
ninguna zona; con `group("org:partner")` obtiene los derechos que `access.datalog`
da a `org:partner`, salvo `admin.*`; ninguno de los dos alcanza `admin.roots.*` ni
`admin.config.set`.

## 9. Seguridad

### 9.1 Modelo de amenazas

La especificación pretende proteger contra los siguientes atacantes:

| Atacante | Capacidades | Protección |
|---|---|---|
| Espía pasivo | lee todo el tráfico, también para descifrarlo más tarde | Noise, forward secrecy, perfil `pq` |
| Atacante con un ordenador cuántico | rompe X25519 y Ed25519, de forma activa o retroactiva | perfil `pq`: confidencialidad y autenticación híbridas (4.1), Roots híbridos (8.11) |
| Observador de metadatos | ve tamaños, instantes, entradas de discovery | niveles de metadatos (5.3), ID ocultos (2), fallo uniforme (4) |
| Par con derechos de administrador a través de la red | quiere tomar el control de un nodo | lista de Roots y ajustes, por defecto solo en local (11.1); ningún acceso total sin token (8.1) |
| Abuso de `node.nat.dialback` | quiere hacer que se marquen equipos ajenos | solo la IP del llamante, 4 pruebas por minuto, la misma dirección 1 vez (13.2) |
| Usuario de un relay | quiere consumir ancho de banda o leer lo que pasa | se requiere derecho, límites; por dentro cifrado de extremo a extremo (13.3) |
| Llamante de un workflow | quiere alcanzar a través del flow más de lo que él mismo puede | token de flow solo con los derechos del flow, restringido a los nodos de destino; ninguna llamada `admin.`, `$` o `flow.` desde flows (12.2, 12.3) |
| Atacante activo en la red | modifica, repite o descarta paquetes | claves autenticadas, AEAD, bloqueo de envío del respondedor (4) |
| Extraño sin `appKey` | alcanza los puertos | el mensaje 1 falla; límites (9.2) |
| Participante sin derechos | completa handshakes, genera un número arbitrario de ID de par | modo cerrado (8.10), límites (9.2) |
| Par autorizado | quiere más de lo que permite su token, o agotar recursos | políticas (8.5), créditos (6.3), límites (6.5, 9.2), comprobación de los argumentos (9.3) |
| Ladrón de un token | tiene los bytes del token, pero no la clave | vinculación `holder` al ID de par verificado por Noise |
| Ladrón de una clave de nodo o de Root | se hace pasar por un nodo o emite tokens | revocación, vigencias cortas, procedimiento de emergencia (9.4) |
| Participante malicioso en discovery | entrega records falsos, antiguos o demasiado grandes | firma, `seq`, límites, reglas para marcar (2) |
| Ataque a la cadena de suministro | dependencia manipulada | requisitos para las implementaciones (9.3) |

**No objetivos** (riesgos residuales):
- **Quién habla con quién**: los niveles de metadatos (5.3) ocultan el contenido, el tamaño y, en
  el nivel 2, también la actividad, pero no las direcciones IP de los interlocutores. Un relay
  (13.3) oculta las direcciones IP entre ellos, pero él mismo ve quién está conectado con quién.
  Solo una red de anonimización oculta esto por completo.
- **Copias restringidas de tokens frente a ordenadores cuánticos**: véase el riesgo residual en 8.11.
- **Tiempo de ejecución constante en JS**: JavaScript no garantiza un tiempo de ejecución constante.
- **Nodo comprometido con un token válido**: sigue actuando hasta la revocación o la caducidad.
- **DoS volumétrico**: contra los ataques puros de ancho de banda solo ayuda la protección a nivel
  de red.
- **Errores en la aplicación**: la autorización decide *quién* puede llamar a un método, no qué
  hace el handler con los argumentos.

### 9.2 Límites

Todo nodo DEBE limitar los siguientes recursos. Los valores son recomendaciones
(DEBERÍA) y se pueden configurar (nombres y rangos permitidos en 11.4).

| Límite | Recomendación | Si se supera |
|---|---|---|
| Conexiones en total (contando las propias, desde 0.101) | 1024 | cerrar de inmediato la nueva conexión; el nodo entonces no establece ninguna propia (error `limit`) |
| Conexiones por ID de par (contando las propias, desde 0.101) | 4 | cerrar la nueva conexión; el nodo entonces no establece ninguna propia (error `limit`) |
| Conexiones por dirección IPv4 o /64 de IPv6 (IPv4 en IPv6, `::ffff:a.b.c.d`, cuenta como IPv4; las conexiones por el transporte local no cuentan, 11.1; detrás de un proxy de `ws.trustedProxies` cuenta la IP reenviada, 3.1) | 16 | cerrar la nueva conexión |
| handshakes en curso a la vez | 64 | cerrar la nueva conexión |
| nuevos handshakes por IP (sin el transporte local, 11.1) | 10 por segundo | cerrar la nueva conexión |
| Duración de un handshake (sobre WebSocket desde la aceptación TCP, con el upgrade, 3.1) | 10 s | cerrar la conexión |
| Tiempo hasta la admisión (8.10) | 10 s | cerrar la conexión |
| Tiempo de espera por inactividad | 5 min sin llamadas abiertas, incluidos los `NOTIFY` entrantes con el handler en ejecución (6.5); un `node.conn.hold` abierto (13.1) cuenta como llamada abierta (no en el nivel de metadatos 2 para los pares configurados) | `$goaway` con el motivo 1 (6.6), después cerrar |
| llamadas entrantes abiertas por conexión | 64 | `ERROR 429` (6.5) |
| bytes en búfer por conexión (DEBE, 6.5) | 8 MB (items que la aplicación aún no ha recogido; el tamaño puede estimarse) | dejar de leer del socket hasta que la aplicación haya procesado datos (contrapresión a través del transporte; no hay deadlock, porque la recogida vacía el búfer; indicación para las aplicaciones en 6.5) |
| Tokens por par | 8 | ignorar los demás |
| Tamaño de un token | 4 KB | ignorar el token |
| Bloques por token | 8 | ignorar el token |
| Evaluación de Datalog | 1000 facts de los tokens, 100 iteraciones, 5 ms (fijarlos siempre explícitamente, los valores por defecto de las bibliotecas difieren) | el token no concede ningún derecho para esta llamada; no almacenarlo en caché (8.5). El tiempo es tiempo de reloj y bajo carga no siempre basta: si la evaluación termina por el tiempo, el nodo DEBERÍA repetirla una vez antes de rechazar |
| Caché de tokens | 10 000 entradas | desalojar las usadas hace más tiempo |
| Entradas por consulta de `$revocations` (8.8) | 10 000 | interrumpir la consulta, continuar en el siguiente intervalo |
| Caché de manifiestos | 1 000 entradas | desalojar las usadas hace más tiempo |
| Record de direcciones | 16 direcciones, 1 KB (sin `static-ek`) | descartar el record |
| Caché de claves ML-KEM estáticas | 10 000 entradas | desalojar las usadas hace más tiempo |
| Obtención de claves estáticas (4.1) por IP (sin el transporte local) | 10 por minuto | cerrar la conexión sin respuesta; entrada `rejected` con `keyFetch` (9.3) |
| Reconexión para claves estáticas (4.1) | 2 por solicitud de conexión | error de conexión |
| intentos de conexión simultáneos del gestor de conexiones (13.1; también con `"connect": false`; un intento a través de un relay cuenta como uno, y marcar el relay para ello no ocupa ninguna plaza más) | 8 | esperar, en el orden en que empezaron |
| `node.nat.dialback` por llamante | 4 por minuto, la misma dirección 1 vez | `ERROR 429` |
| `node.nat.dialback` simultáneos en el nodo | 4 | `ERROR 429` |
| `node.load.watch` por conexión | 1 | `ERROR 429` |
| `$invite`: intentos fallidos (`403`) por dirección IPv4, /64 de IPv6 o par de relay (desde 0.84) | 5 en 10 min (ventana fija desde el primer intento fallido; `400` y `429` no cuentan) | `ERROR 429` hasta el final de la ventana |
| `$invite` en el nodo (desde 0.84) | 4 a la vez, 60 intentos por minuto | `ERROR 429` |
| Argumentos de `$invite` (desde 0.84) | 32 bytes, con `back` 12 288 bytes (CBOR de la lista) | `ERROR 400` |
| Relay: reservas | 128 | `ERROR 429` |
| Audit log: entradas | 100 por segundo (ventana fija desde la primera entrada) | descartar y contar; entrada `dropped` (9.3) |
| Atraso de un flujo en directo de la API de administración (11.1) | 1024 items | terminar el flujo con `ERROR 429` |
| Relay: conexiones reenviadas | 256 | `ERROR 429` |
| Relay: tasa de datos por conexión | 1 MB/s | dejar de leer (contrapresión) |
| Relay: duración de una reserva | 1 h, después renovar | terminar la llamada con `DONE` |
| Ejecución de un workflow | 100 pasos, 60 s, 16 subllamadas en paralelo, 8 MB, 10 000 unidades de coste CEL | `ERROR 500` (12.4) |
| Workflows por flow host | 1000 | rechazar `admin.flows.put` con `ERROR 429` |
| ejecuciones de workflow simultáneas por host | 256 | `ERROR 429` |
| Intentos de conexión del gestor de conexiones por IP de destino (IPv6 por /64, cada nombre DNS por separado; contando las indicaciones de la aplicación; a través de un relay cuenta la IP del relay si para ello tiene que marcarlo primero) | 10 por minuto | omitir el intento |
| `node.conn.hold` abiertos (13.1) | 1 por conexión, 256 en el nodo | `ERROR 429` |

Sobre la evaluación de Datalog: para el límite de facts, las bibliotecas cuentan todos los facts
de la evaluación, también los locales (8.4, hasta 10 000) y los de la llamada, pero solo lo
comprueban cuando surgen facts nuevos. Por eso un nodo pasa a la biblioteca
`datalogFacts + Zahl der lokalen Facts + 21` (5 facts de la llamada, como máximo 16 `arg`);
de lo contrario, con un `access.datalog` grande, falla todo token que tenga una regla. Un
límite de pasos, como el que además tiene biscuit-auth (Rust, JS) (por defecto 1000), DEBE
estar desactivado (`max_steps` al valor máximo): `biscuit-go` no lo conoce, y ya 300
facts en un token o 2000 facts locales lo superan, porque cuenta cada fact que se
examina. El límite de tiempo protege contra tokens costosos, no contra una máquina
sobrecargada. Un nodo DEBERÍA analizar (parse) las políticas y los facts locales (8.4) una sola
vez y evaluar el authorizer una vez al arrancar con un token de prueba que siga el
mismo camino que las llamadas reales (políticas, facts locales, facts de la llamada,
caducidad, prefijo). De lo contrario, la primera comprobación puede exceder el límite de
tiempo: en JS, sin calentamiento, tarda unos 20 ms debido a la compilación del WASM, con un
token de prueba demasiado simple todavía 13 ms, con el camino real menos de 1 ms y después
alrededor de 0,1–0,2 ms.

Por qué es necesario el presupuesto de bytes: los créditos solo limitan el número de items. Sin
presupuesto, un par podría ocupar en el peor caso 64 llamadas × 16 items × 64 KB = 64 MB por
conexión.

### 9.3 Requisitos para las implementaciones

- **Comprobar los argumentos**: las bibliotecas DEBERÍAN ofrecer por método un esquema para los
  argumentos (tipos, longitudes; formato en la sección 7.2) y comprobarlo antes del handler. Ante
  una infracción, el nodo responde con `ERROR 400`. Sin esquema, solo el tamaño de un frame (5)
  limita los argumentos.
  - **Orden**: método desconocido `404`, kind equivocado `400` (6.2), no permitido
    `403` (8.5), y solo entonces el esquema `400`. Así un par sin el derecho no puede sondear los
    esquemas a través de los errores. Un `NOTIFY` con argumentos incorrectos se descarta en
    silencio.
  - **Mensaje** (DEBERÍA): `<pfad>: <grund>` con la ruta a partir de `args`, los índices y
    las claves enteras entre corchetes, las claves de texto con punto, p. ej.
    `args[0].limits.connections: type`. Así todas las implementaciones notifican el mismo texto.
  - Se comprueba `args`. El nodo DEBERÍA comprobar del mismo modo `input` (items del flujo de
    entrada), cada item antes del handler: a la primera infracción termina la llamada con
    `ERROR 400` y el mensaje a partir de `input` (p. ej. `input.n: type`) y cancela el
    handler; el item incorrecto no llega a este. `item` y `result` describen la
    salida propia.
  - **Comprobar las salidas** (`vectors/output.json`): el nodo llamado DEBERÍA comprobar el
    resultado y los items contra `result` o `item` antes de enviarlos. Un item incorrecto no
    llega a la línea; el handler recibe el error al enviar, todo envío posterior falla
    igualmente, y la llamada termina con `ERROR 500` sin texto (como en un fallo catastrófico,
    sin detalles del esquema para extraños), aunque el handler capture el error. En local, el
    hook `onHandlerError` notifica el lugar, p. ej. `result.total: type` o
    `item: min` (ruta como en `args`, raíz `result` o `item`). Si falta el resultado,
    se comprueba `null`. Se puede desactivar en la biblioteca si la comprobación es demasiado
    costosa.
    El llamante PUEDE comprobar por sí mismo con la opción `validate`: la biblioteca obtiene
    `$describe` una vez por conexión y comprueba el resultado y cada item cuando la
    aplicación lo recoge; ante el primer item incorrecto cancela la llamada (`ERROR 499`)
    y notifica en local `item: …`, también al recoger más tarde el resultado; un resultado
    incorrecto lo notifica como `result: …`. Así no tiene que confiar ciegamente en un nodo
    ajeno.
  Un método PUEDE fijar un límite más pequeño para el tamaño de item.
- **Audit log**: un nodo DEBERÍA registrar: las llamadas rechazadas (403) con ID de par
  y método, los errores de conexión (5.1), los tokens no válidos, las conexiones rechazadas
  (9.2, 8.10). El propio log tiene un rate limit (9.2). Los ID de par figuran en él de forma
  seudónima; los plazos de conservación y el truncamiento de las direcciones IP, en la sección
  14.3.
  - **Entrada** (DEBERÍA, `vectors/audit.json`): CBOR `audit-entry` (Anexo C), es decir,
    `[zeit-ms, art, peer, ip, detail]`. `peer` es el seudónimo (16 bytes, 14.3) o
    `null`, `ip` la dirección en la notación de 14.3 o `null` (siempre `null` en las
    conexiones por el transporte local, 11.1).
  - **Tipos**:

    | Tipo | Cuándo | `detail` | `peer` | `ip` |
    |---|---|---|---|---|
    | `forbidden` | `ERROR 403` a un método de aplicación; NOTIFY prohibido tras la admisión | nombre del método | sí | no |
    | `token` | `addToken` con un resultado distinto de `ok`/`duplicate` (8.7); el token de `$token` no corresponde a la referencia | resultado o `hash` | sí | no |
    | `conn` | longitud 0 o descifrado fallido | `transport` | sí | sí |
    | `conn` | CBOR o frames no válidos, regla de 5.1 infringida | `protocol` | sí | sí |
    | `rejected` | límite antes del handshake (9.2) | `total`, `handshakes`, `ip`, `rate` | no | sí |
    | `rejected` | límite por par tras el HELLO (9.2) | `peer` | sí | sí |
    | `rejected` | obtención de claves estáticas por IP (9.2, desde 0.101) | `keyFetch` | sí | sí |
    | `rejected` | plazo de admisión vencido (8.10) | `admission` | sí | sí |
    | `invite` | canje de una invitación con `$invite` (2, desde 0.83; escrito desde 0.84) | motivo `ok`, `unknown`, `expired`, `used`, `declined`, `rate`, con invitación conocida ` <id>`; nunca el código | sí | no |
    | `dropped` | primera entrada tras las descartadas (rate limit) | número como texto | no | no |

  - **Con parquedad** (14): la dirección IP solo figura en los eventos de la conexión (`conn`,
    `rejected`). Los argumentos nunca van al log. Un final de conexión normal, los errores del
    socket y los handshakes fallidos (sin ID de par, en su mayoría escáneres; limitados por
    9.2) no van al log. Un NOTIFY anterior a la admisión se descarta sin entrada.
  - Los errores al escribir el log no detienen el nodo.
  - **Lectura** (`admin.log`, 11.1): con carpeta, de los archivos diarios a partir del día de
    `since`; si no, de la memoria. Un archivo con el final dañado (interrupción durante la
    escritura) se lee hasta la primera entrada que no se puede leer.
- **Cadena de suministro**: el menor número posible de dependencias, lockfiles con versiones
  fijas, comprobación periódica de vulnerabilidades conocidas (p. ej. `npm audit`,
  `govulncheck`, `cargo audit`). Las
  implementaciones criptográficas propias (p. ej. Noise en JS) DEBEN verificarse contra los
  vectores de prueba (Anexo B) y contra una segunda implementación.
- **Textos de error**: con `ERROR 500` NO DEBERÍA enviarse ningún texto de error interno
  (stacktraces, rutas, mensajes de bibliotecas). El texto solo corresponde a los códigos que el
  handler establece deliberadamente.
- **Secretos**: los seeds, `dk` y las claves derivadas se sobrescriben después de usarlos, en la
  medida en que el lenguaje lo permita.
- **Los logs son metadatos**: un log con ID de par y métodos muestra quién hizo qué y cuándo.
  Los logs DEBEN borrarse al cabo de 30 días como máximo (14.3); el contenido de los argumentos
  no debe figurar en el log.

### 9.4 Emergencia: claves robadas

- **Clave de nodo**: revocar todos los tokens de este holder, generar una clave nueva,
  emitir tokens nuevos.
- **Clave de Root**: eliminar el Root de todas las listas de Roots (configuración de cada
  nodo), crear un Root nuevo, volver a emitir todos los tokens.
- Las redes DEBERÍAN usar Roots separados por ámbito de responsabilidad, para que una pérdida no
  afecte a todo.
- **Datos personales**: comprobar si hay datos personales afectados y, en caso afirmativo,
  cumplir las obligaciones de notificación (RGPD 72 h, LPD suiza lo antes posible; sección 14.5).

### 9.5 Hora

La caducidad de los tokens y la validez de los records de direcciones dependen del reloj. Quien
pueda alterar el reloj de un nodo (p. ej. mediante NTP falsificado) puede prolongar tokens
caducados. Por eso los nodos DEBERÍAN usar una hora autenticada (NTS en lugar de NTP). Si el
reloj propio se desvía más de 5 min de las horas `seq` de records de direcciones recientes de
otros pares, el nodo DEBERÍA notificarlo en el log.

### 9.6 Ordenadores cuánticos

Un ordenador cuántico capaz de romper la criptografía rompería X25519 y Ed25519.
ChaCha20 y BLAKE2s con 256 bits siguen siendo seguros. En el perfil `pq`, todo punto en el
que un ordenador así podría causar daño está protegido de forma híbrida:

| Qué | Amenaza | Protección en el perfil `pq` |
|---|---|---|
| Confidencialidad | el tráfico grabado hoy se descifra más tarde | ML-KEM-768 efímero (4.1) |
| Autenticación de los pares | un atacante activo se hace pasar por un par | claves ML-KEM-768 estáticas (1, 4.1) |
| Claves de Root, tokens | se puede falsificar cualquier token | sello ML-DSA-65 (8.11) |
| Revocaciones | revocaciones falsificables (invalidar tokens ajenos) | segunda firma con ML-DSA-65 (8.8) |
| Records de direcciones y entradas pkarr | desviar hacia direcciones falsas | sigue siendo Ed25519: solo DoS, porque falla la autenticación PQ (8.11) |
| Bloques de atenuación | eliminar restricciones (solo aprovechable con la clave del holder) | riesgo residual (8.11) |

Todo sigue siendo híbrido: un atacante tiene que romper tanto el procedimiento clásico como el
poscuántico. Por tanto, una futura debilidad solo en ML-KEM o en ML-DSA tampoco causa
daño.

Intercambiabilidad: mediante el prefijo multicodec del ID de par y del ID de Root, los
bits de `features` y la cabecera de algoritmo en COSE.

Según el borrador NIST IR 8547, procedimientos como Ed25519 y X25519 deben considerarse
obsoletos a partir de 2030 y dejar de estar permitidos a partir de 2035. Por ello, el perfil
`classic` es solo una opción de transición.

## 10. Comparación con Alligator 1.x

| Qué                       | Alligator 1.x                                 | Alligator v2                                   |
|---------------------------|-----------------------------------------------|-------------------------------------------|
| Direcciones               | URL `shs+tcp://key@host:port`, una por entrada | ID de par + lista de Multiaddr, records firmados |
| Handshake                 | SHS (~320 B, 2 RTT) + manifiesto entero       | Noise IK, 1 RTT; 4,7 KB (`pq`) o 222 B (`classic`) |
| Manifiesto                | en cada conexión, con `desc`/`usage`          | hash de 16 bytes, se obtiene solo si falta en caché |
| Direccionamiento de métodos | ruta de texto en cada llamada               | ID entero (1 byte)                        |
| Modelo de llamada         | async/source/sink/duplex, sin resultado de flujo | una primitiva + notify, resultado también con flujos |
| Sobrecarga por mensaje    | box stream 34 B por chunk                     | 18 B por paquete agrupado                 |
| Control de flujo          | ninguno                                       | créditos por llamada                      |
| Derechos                  | grupos/identidades replicados (sincronización completa) | Biscuit, comprobado en local, en caché por hash |
| Reposo                    | ping de aplicación cada 15 s por conexión     | 0 bytes                                   |
| Poscuántico               | no                                            | perfil `pq` por defecto: confidencialidad, autenticación y Roots híbridos |
| Metadatos                 | tamaños e ID de par visibles                  | padding por defecto, tráfico de cobertura opcional, ID ocultos |
| Administración            | aplicación de administración, identidades y grupos por replicación | API de administración unificada, tokens firmables sin conexión |
| Alcanzabilidad            | no forma parte de Alligator 1.x               | establecimiento automático, relay, hole punching, balanceo de carga |
| Workflows                 | no                                            | conectar funciones como un grafo, ofrecerlas como un método nuevo |
| Protección contra sobrecarga | ninguna                                    | límites para conexiones, llamadas, bytes, tokens |

## 11. Administración

Una red se administra con el comando `alligator` (un programa en Rust, desde 0.53;
línea de comandos y más tarde la aplicación de escritorio, véase `PLANUNG.md`; salidas en
alemán o en inglés según el idioma del sistema, `--lang de|en`). El mismo comando también
arranca nodos: `alligator run [node.json] [--engine rust|node|go] [--program datei]
[--module datei.ts]…` con API de administración. `rust` (predeterminado) ejecuta el nodo en el
proceso, `node` en Node.js con las funciones y los flujos de los módulos (cada uno exporta
`methods`; `--module` elige `node` por sí solo), `go` con el programa `alligator-node`
o con un programa propio que use la biblioteca. Cada engine se anuncia con
una línea JSON en stdout (`peer`, `addresses`, `webSockets`, `local`, `discovery`,
`methods`; `webSockets` desde 0.90: las URL de los listeners WebSocket según 3.1; desde 0.110
`"newKey": true` si el nodo acaba de crear su seed, 11.4).
Todas las demás líneas del engine, anteriores y posteriores a la línea de arranque, las
transmite `alligator run` sin cambios (desde 0.106; antes se perdía la salida estándar
posterior a la línea de arranque). Si al cabo de 15 s no hay línea de arranque, el comando
dice a qué espera y sigue esperando. El texto de arranque indica la procedencia de los métodos
propios (módulos o el programa). Ctrl+C termina el engine limpiamente (este lo recibe
directamente) y el comando notifica «nodo detenido» ("node stopped"); un segundo Ctrl+C
termina el engine de inmediato.
`alligator ui` inicia la aplicación de escritorio (`alligator-ui` junto al comando, Tauri,
desde 0.55); desde 0.57 también puede firmar (archivo de Root, tokens, revocaciones, tickets
con código QR) y desde 0.58 arrancar nodos como `alligator run` (los mismos engines y la
misma línea de arranque), crear nodos nuevos como `alligator node init` y editar `node.json`.
Los nodos arrancados desde la aplicación siguen en ejecución cuando la ventana está cerrada
(icono en el área de notificación) y terminan con la aplicación. Desde 0.59 existe como
instalador con actualizaciones firmadas (11.5).
Un ticket de `node.json` sin direcciones indicadas toma las direcciones de listen excepto
`0.0.0.0`, `::` y el puerto 0 (este solo lo elige el sistema al escuchar).
`root`, `token`, `ticket` y `release` (firmar actualizaciones, 11.5) se ejecutan sin conexión
con la clave del Root, `node …` habla con
nodos en ejecución. Esta sección establece lo que toda
implementación de nodo DEBE ofrecer para ello, de modo que un administrador pueda administrar
igual los nodos en JS, Go y Rust.

`alligator new project|network|service <name>` (desde 0.110) crea proyectos: el código de cada
servicio en `services/<name>` (Rust, TypeScript o Go); los ajustes de cada red, separados de él,
en `networks/<netz>/<service>` (`node.json` y `access.datalog` según 11.4, sin seed), y, por
cada red, un `net.json` con `appKey`, perfil, Roots y la dirección de escucha. El Root de cada
red está fuera del proyecto, en `.alligator`, en la carpeta del usuario (`ALLIGATOR_HOME`).
`project.json` y `net.json` solo los lee el comando; en ejecución, un nodo solo necesita su
carpeta con `node.json`.
`alligator dev [name]… [--network dev]` (desde 0.110) compila y arranca los servicios de un
proyecto con la herramienta de su lenguaje (reconocido por `Cargo.toml`, `package.json` o
`go.mod`) y con los ajustes de esta red, muestra su salida precedida del nombre y vuelve a
compilar y arrancar un servicio cuando cambian su código o sus ajustes. Si no se puede compilar,
sigue en ejecución la versión anterior.

La línea de comandos llega a un nodo en ejecución a través de la API de administración
(`alligator node …`, informativo):
- **Destino local**: basta con `node.json`; de él se derivan el ID de par, la app key, el perfil
  y la dirección del transporte local (11.1). No hace falta ningún token.
- **Destino a través de la red**: ID de par, dirección, app key, perfil y un token que el Root
  haya emitido al administrador. El administrador es un par con identidad propia (`admin.seed`,
  no incluirlo nunca en el repositorio, igual que `node.seed`); DEBERÍA usar la misma identidad
  también en local, para que el audit log lo reconozca.
- El destino recordado (`admin.target.json`) contiene únicamente rutas y datos públicos,
  ninguna clave.
- **Destino sin indicar** (desde 0.104): primero las opciones, después el destino recordado y
  después el `node.json` de la carpeta de trabajo; `--node` acepta también una carpeta (su
  `node.json`). Donde se exigen ID de par y dirección, basta con un ticket (2):
  `--peer alg1…` (texto o archivo; `--addr`, entonces, solo como complemento) y
  `node connect <node.json|ordner|ticket|peer-id>`; el perfil se deduce del ID de par. También
  `token issue` acepta un ticket en lugar del ID de par.
- **Mensajes claros** (desde 0.104): si en la dirección no escucha nadie (no hay pipe, no hay
  socket, TCP rechazado), la herramienta notifica «ningún nodo en ejecución»
  ("no node running") o «nadie responde» ("nothing answers") en lugar de un handshake fallido
  (Rust: `TransportError::Unreachable`). Los códigos 403, 404, 429, 499, 502, 503 y 504
  aparecen con una explicación. Una dirección que Git Bash ha convertido en una ruta
  (`C:/Program Files/Git/ip4/…`) la rechaza el comando, remitiendo a `MSYS_NO_PATHCONV=1`.
  `alligator --version` indica la versión.
- **Salida legible** (desde 0.104): los tiempos como fecha (`since`, `end` en `node peers`),
  `addresses` vacías como aviso de que el nodo no conoce ninguna dirección pública, y como
  texto los bytes que `$describe` describe como Multiaddr (p. ej. `node.nat.observed`).
  `node methods --own` muestra solo los métodos sin `admin.` ni `node.`. `node call`
  llama a los métodos de protocolo `$manifest`, `$lookup`, `$describe` y `$ping` mediante su
  ID fijo (7.3). La tabla de `--candidates` tiene columnas alineadas e ID de par abreviados
  (6 caracteres … 6 caracteres, como la aplicación). Las descripciones de los métodos
  integrados (`desc` en `$describe`) no mencionan números de PLANUNG.
- **Llamar como un nodo** (desde 0.107): `--as <node.json|ordner>` usa a través de la red
  (`--peer`) la identidad de ese nodo y sus tokens de `held/`, primero los que son para el
  destino (como el propio nodo, EL26), en lugar de `admin.seed` y `--token`; el `appKey`
  procede de su `node.json`. Así se llama, p. ej., como nodo invitado. En local, `--as` no se
  aplica. `node config set invite.groups='["g"]'` activa las invitaciones.
- **Cancelar** (desde 0.106): Ctrl+C durante `node call` (también con `--balance`) cancela la
  llamada con CANCEL (ERROR 499, 6.1), cierra la conexión de forma ordenada y lo notifica; un
  segundo Ctrl+C termina el comando de inmediato.
- Un handshake que falla en silencio (9.3) se ve igual para la herramienta tanto si es erróneo
  el ID de par o la app key como si ha actuado un límite. Por ello una herramienta DEBERÍA
  repetirlo unas pocas veces con pausas crecientes (p. ej. 250, 500, 1000 ms) y después
  nombrar todas las causas posibles.
- Si el nodo cierra la conexión solo después del handshake (no admitido, 8.10: ningún
  token válido antes del plazo), la herramienta ve `502` en la primera llamada. DEBERÍA
  notificarlo como «no admitido» („nicht zugelassen“), con las causas: ningún token para el ID
  de par propio, token caducado o revocado, Root desconocido para el nodo, límite del nodo.
- La identidad propia tiene un ID de par distinto por perfil (mismo seed). Una herramienta
  DEBERÍA mostrar ambos; un token para la herramienta nombra el ID en el perfil de su Root.
- **`node call` según el tipo** (0.68): el tipo figura en el manifiesto (7.1). Una llamada
  muestra el resultado; notify, nada. Un source muestra sus items uno por línea (JSON, los
  bytes como `hex:…`); con `--out datei`, los items de bytes van al archivo, y cualquier otro
  item es un error. Sink y duplex envían `--in datei` en trozos de 32 KiB como bytes; si no,
  un item por cada línea de la entrada estándar (JSON, `hex:…` o texto; las líneas vacías no
  cuentan, se termina con Ctrl+Z o Ctrl+D); un duplex muestra las respuestas mientras envía.
  Tras un flujo, el resultado sigue como última línea, salvo que sea `null` (en un sink,
  siempre). `--in` solo se admite con sink y duplex, `--out` solo con source y duplex. Con
  `--balance` (13.5) rige lo mismo; un sink distribuido toma su entrada por adelantado como
  lista, porque puede volver a empezar en otro sitio. Al final, el comando cierra sus
  conexiones de forma ordenada (6.6), de modo que también un notify sale con seguridad
  (desde 0.69; antes esperaba para ello una respuesta de `$describe`).
- Si un método tiene un esquema de argumentos (`args` como tupla, 7.2), una herramienta gráfica
  DEBERÍA ofrecer un formulario a partir de él (un campo por elemento según el tipo, `opt` al
  final dejado vacío = omitido) y JSON solo si se pide. Las listas y los maps como entradas que
  añadir y quitar, los campos opcionales de un `struct` activables, en `union` primero la
  forma; lo mismo para los items del flujo de entrada (`input`).
- Una herramienta muestra los secretos ocultos hasta que se revelan: tokens, tickets,
  frases de contraseña, la app key (también en `node.json` en el editor). Al copiar se obtiene
  el valor completo. Los ID (pares, Roots, revocaciones) no son secretos; aun así, una
  herramienta DEBERÍA poder ocultarlos en todas partes si se pide (miradas por encima del
  hombro).
- Archivos: un valor está limitado a algo menos de 64 KB (5). Por eso una herramienta envía un
  archivo a métodos de tipo 1 o 3 como una secuencia de items de bytes (trozos de hasta 60 KB)
  y, si se pide, escribe los items de bytes de los tipos 2 o 3 concatenados en un archivo.
  PUEDE leer de un archivo valores de bytes individuales (argumento, resultado) de hasta 60 KB
  o guardarlos en uno. Los archivos los lee y escribe la parte con acceso a archivos, no
  la interfaz.
- Los argumentos en la línea de comandos son JSON, los bytes `hex:…`; la respuesta muestra los
  bytes como `hex:…` y los ID de par como texto. Muestra los errores con el código y el mensaje
  del nodo, p. ej. `400 args[0].seed: unknown` (9.3).

### 11.1 API de administración

La API de administración consta de métodos de aplicación corrientes con el prefijo `admin.`.
Figuran en el manifiesto, el nodo les asigna sus ID como a todos los métodos de aplicación, y
el authorizer los comprueba según la sección 8. Un administrador obtiene acceso, p. ej., con
`right_prefix("admin.")`. A falta de otra elección, las implementaciones asignan los ID 40 a
54 en el orden de la tabla (`admin.status` 40 a `admin.config.set` 54, sin
`admin.privacy.*`), además de `admin.privacy.export` 55 y `admin.privacy.delete` 56,
`admin.roots.info` 83 y `admin.roots.scope` 84 (0.96; 57–65 están asignados a `node.load.*`,
`node.nat.*` y `node.relay.*`, 66–81 a invitaciones y dispositivos propios, 82 a
`node.conn.hold`, 90–92 a la DHT); una aplicación PUEDE elegir otros. `$describe` entrega para
cada método de administración `desc`, `args`, en los flujos `item`, y `result` (7.2); los
esquemas están en `vectors/schema.json` (`admin`) y son los mismos bytes en todas las
implementaciones.
`admin.config.set` toma un `struct` con `mode` (`open`/`closed`), `listen`, `limits`
(map con `uint`), `metadata` (`uint`, 0–2), `adminRemote`, `trustGroupsFrom` (lista de
ID de Root o `null`, 0.95) e `invite` (map, desde 0.107); cualquier otra clave es `unknown`.
`limits` e `invite` cambian solo las claves indicadas, las demás se mantienen; se comprueba
todo el `node.json` resultante (11.4).

| Método | kind | Argumentos | Resultado o items |
|---|---|---|---|
| `admin.status` | 0 | `[]` | `admin-status` (Anexo C) |
| `admin.peers` | 2 | `[live: bool]` | Items: `peer-info` (Anexo C); resultado: número de items |
| `admin.log` | 2 | `[since: uint, live: bool]` | Items: entradas del audit log (9.3, `audit-entry`) a partir de `since` (hora en ms); resultado: número de items |
| `admin.roots.ls` | 0 | `[]` | `[* root-id]`: los Roots de `node.json`, sin el propio (8.1), incluidos los que tienen ámbito (desde 0.96; de 0.82 a 0.95 estos venían como objeto) |
| `admin.roots.info` | 0 | `[]` | `[* root-info]` ordenado por ID en forma de texto, sin el propio; `scope` solo en un Root con ámbito (8.12, desde 0.96) |
| `admin.roots.add` | 0 | `[root-id, ? root-pq-key / null, ? scope]` | `null`, también si el Root ya está; `root-pq-key` en el perfil `pq` (11.4); si el Root no corresponde al perfil, `ERROR 400`. `scope` (desde 0.96, en lugar de `groups` de 0.82) solo se aplica a un Root nuevo, uno existente queda como está; un ámbito erróneo, `ERROR 400` |
| `admin.roots.scope` | 0 | `[root-id, scope / null]` | `null`; fija el ámbito (8.12), `null` lo elimina; `ERROR 404` si el Root no está en `node.json`, `ERROR 400` con un ámbito erróneo, con los hallazgos (desde 0.96) |
| `admin.roots.remove` | 0 | `[root-id]` | `null`; un ID de Root no válido da `ERROR 400` (antes que 404), `ERROR 404` si no está en `node.json` |
| `admin.groups.ls` | 0 | `[]` | `[* group]` ordenado por nombre (`group` en el Anexo C, 8.4) |
| `admin.groups.set` | 0 | `[name, [* methode], [* präfix]]` | `null`; sustituye el grupo por completo; sin métodos ni prefijos, `ERROR 400` |
| `admin.groups.remove` | 0 | `[name]` | `null`; `ERROR 404` si el grupo es desconocido |
| `admin.tokens.ls` | 0 | `[]` | `[* token-ref]` en orden ascendente: los tokens propios del nodo como holder |
| `admin.tokens.put` | 0 | `[token-text, ? root-id]` (11.2) | `token-ref`; un token rechazado da `ERROR 400` con el motivo (`token rejected: <grund>`); con `root-id`, un token de un Root en el que el nodo no confía (desde 0.84) |
| `admin.tokens.remove` | 0 | `[token-ref]` | `null`; `ERROR 404` si es desconocido; borra también `held/<token-ref>.root` y `.from` (desde 0.86) |
| `admin.revocations.put` | 0 | `[eintrag]` | `null` si es nueva o ya conocida; si no, `ERROR 400` con el motivo (no válida, Root desconocido, caducada) |
| `admin.privacy.export` / `.delete` | 0 | `[peer-id]` | `privacy-export` o `privacy-delete` (Anexo C); acceso o supresión (14.4); un ID de par no válido da `ERROR 400` |
| `admin.invites.ls` | 0 | `[]` | `[* invite-info]` (Anexo C) ordenado por `id`, nunca el código; sin `invite`, `[]` (2, desde 0.83) |
| `admin.invites.create` | 0 | `[invite-create]` (Anexo C) | `{"id", "text", "expires"}`; errores `ERROR 400` con ruta, p. ej. `args[0].groups[1]: scope` para un grupo fuera de `invite.groups`; sin `invite`, `ERROR 400` (2, desde 0.83) |
| `admin.invites.remove` | 0 | `[id]` | `null`; borra una invitación abierta; `id` que no sean 16 caracteres hex en minúscula, `ERROR 400`; desconocido, `ERROR 404`; con tokens de un canje todavía válidos, `ERROR 400` (en ese caso, revocación) |
| `admin.invites.revoke` | 0 | `[id, ? peer-id]` | `uint`: número de entradas de revocación; revoca los tokens de todos los canjes o de uno y los elimina del registro de datos (2, desde 0.84); desconocido, `ERROR 404` `unknown invitation`; par sin canje, `ERROR 404` `peer did not redeem this invitation`; ID de par no válido, `ERROR 400` |
| `admin.invites.pending` | 2 | `[live: bool]` | flujo de `invite-pending` (Anexo C), los canjes en espera (primero los más antiguos); con `live` siguen los nuevos y los terminados (con `end`); el resultado es el número (2, desde 0.85) |
| `admin.invites.confirm` | 0 | `[id, peer-id, ok: bool]` | `null`; confirma o rechaza un canje en espera; si no hay ninguno que corresponda, `ERROR 404` `no waiting redemption`; en otro caso, `ERROR 400` con ruta (2, desde 0.85) |
| `admin.invites.accept` | 0 | `[invite-text, ? back-groups: [0*4 name]]` | `invites-accept-result` (Anexo C): el nodo marca a A con su propia identidad y sus propios tokens y canjea (2, desde 0.84); con `back-groups` y el bit `mutual`, con un token recíproco (desde 0.85; grupos fuera de `invite.groups`, `ERROR 400` `back-groups[i]: scope`). Errores: `400` (texto no válido, `invitation for another network`), `503` `inviting node unreachable` o `node cannot dial`, `500` `invalid answer to $invite` o `token of the invitation rejected: <grund>`; los errores de A (`403`, `429`, `404`), sin cambios; `device` indica si B pasó a ser un dispositivo propio de A (desde 0.94) |
| `admin.invites.root` | 0 | `[]` | `[root-id, ? root-pq-key]` del Root de invitaciones, para inscribirlo en otros nodos; sin `invite`, `ERROR 400` |
| `admin.invites.lost` | 0 | `[peer-id]` | `{"revoked": uint, "waiting": uint}`: declara perdido un dispositivo propio (2, desde 0.94): Root eliminado, canjes revocados, demás dispositivos y contactos avisados; `waiting` = avisos aún no entregados. Si no es un dispositivo propio, `ERROR 404` `unknown device`; si ya estaba perdido, `ERROR 400` `device already lost` |
| `admin.invites.devices` | 0 | `[]` | `[* invite-device-info]` (Anexo C): los dispositivos propios con ID de Root, perdido sí/no y número de avisos en espera (2, desde 0.94) |
| `admin.config.get` | 0 | `[]` | `node-config` (Anexo C): los valores de `node.json` con todos los valores por defecto |
| `admin.config.set` | 0 | `[{* tstr => any}]` | `null` |
| `admin.flows.ls` / `.put` / `.remove` | 0 | `[]` / `[flow]` / `[name]` | workflows (sección 12), solo en flow hosts |
| `admin.flows.runs` | 2 | `[name / null, live: bool]` | Items: ejecuciones con duración, resultado o error y paso; solo en flow hosts |

- **Métodos de lectura**: `admin.status` notifica como `version` la versión del protocolo
  `"alligator/2"` (no la de la biblioteca), para que todas las implementaciones respondan
  igual. `admin.peers` entrega todas las conexiones, también la del propio llamante
  (`offene-aufrufe` al menos 1); `adresse` es `ip:port` con la IP en la forma de
  9.3, IPv6 entre corchetes. `admin.status` indica en `groups` (0.95) los grupos de los
  tokens propios en `held/`, ordenados, válidos como en 13.5 (prueba), pero contra los
  Roots **propios**; es solo una indicación para el operador, ya que el que un llamante los
  reconozca depende de sus Roots. Sin authorizer, la clave no figura.
- **Respuestas idénticas**: ante el mismo estado, todas las implementaciones responden con
  los mismos bytes CBOR, también con los mismos códigos y mensajes en los errores. Solo son
  necesariamente distintos: en `admin.status`, `peer-id` y `laufzeit-s`; en `admin.peers`,
  `seit` (y `peer-id`, `adresse` del lado remoto); en `admin.log`, la hora y el
  seudónimo (log-key propia de cada nodo).
- **`live`**: tras el estado actual, en `admin.peers` siguen las conexiones nuevas como item y
  las cerradas como item con `ende`; en `admin.log`, cada entrada nueva. Entre el estado
  y los cambios NO DEBE faltar nada. El flujo sigue hasta que el llamante lo cancela. Si queda
  más de 1024 items atrasado (9.2), termina con `ERROR 429`.
- **Métodos de escritura**: los cambios surten efecto de inmediato en el authorizer (salvo
  `admin.config.set`) y van de forma atómica a los archivos de 11.4. Un nodo ejecuta
  como máximo un cambio a la vez, para que dos administradores no se sobrescriban
  mutuamente `node.json`.
- **Roots**: `admin.roots.add` y `.remove` cambian `roots` en `node.json`; un Root con
  ámbito figura allí como objeto (11.4). Un
  Root eliminado retira de inmediato sus tokens del authorizer; su archivo en
  `revocations/` permanece (11.4) y vuelve a aplicarse si el Root regresa. El Root
  propio (8.1) no lo muestran `admin.roots.ls` ni `.info`, y `.remove` no puede
  eliminarlo. `admin.roots.scope` escribe la entrada como texto u objeto (8.12) y
  surte efecto de inmediato; `admin.roots.ls` se mantiene para herramientas antiguas y no
  muestra ámbitos.
- **Grupos**: `admin.groups.set` y `.remove` reescriben `access.datalog` (11.4).
  Si en `node.json` no hay ningún `access`, el nodo crea `access.datalog` junto a
  `node.json` y lo inscribe.
- **Tokens propios**: `admin.tokens.*` administra los tokens que el propio nodo presenta como
  holder, no los que los pares le presentan a él (`tokens/`). `admin.tokens.put`
  comprueba como cuando un par los presenta (8.7, 8.11): comprobación previa, Root conocido, no
  revocado, `holder` = ID de par propio, en el perfil `pq` el sello. El nodo
  los guarda en `held/` (11.4), presenta la selección para el par remoto (8.7, desde 0.97)
  en cada conexión nueva en el HELLO o HELLO_R y envía además un token nuevo con
  `$present` por las conexiones abiertas a cuya selección pertenece (0.95). Con `root-id`
  (desde 0.84,
  PLANUNG EL16, IE9), en lugar de «Root conocido» comprueba la firma con la clave del
  ID de Root y, en el perfil `pq`, `root-pq-key` contra su hash y el sello; en el perfil
  `pq`, el ID de Root también debe ser `pq`. Motivos: `root`, `holder`, `seal` y los de la
  comprobación previa; un ID de Root no válido da `not a valid root ID`. El authorizer no
  aprende el Root al hacerlo.
- `admin.revocations.put` comprueba las firmas (8.8), guarda la entrada, incorpora de inmediato
  el ID de revocación al authorizer y transmite la entrada mediante `$revocations`.
  Así llega a la red una revocación que un Root ha firmado sin conexión.
- **Ajustes**: `admin.config.set` cambia únicamente `mode`, `listen`, `limits`,
  `metadata`, `adminRemote` y `trustGroupsFrom` (11.4); cualquier otra clave da
  `ERROR 400`. `trustGroupsFrom` surte efecto de inmediato y vacía la caché de grupos
  (13.5).
  `seed`, `appKey` y `profile` pertenecen a la identidad; `roots` y `access` tienen
  sus propios métodos. `limits` se combina con los límites anteriores. El nuevo
  archivo se comprueba según 11.4; si hay un error, no se modifica, y la
  respuesta es `ERROR 400` con todos los hallazgos. El cambio solo surte efecto tras un
  reinicio; `admin.config.get` ya muestra el archivo nuevo. `announce` y `local` solo los
  muestra `admin.config.get`: una dirección errónea haría que el nodo no se pudiera encontrar
  o cortaría el acceso local.
- **Acceso local**: un nodo DEBE ofrecer la API de administración también por un transporte
  local (socket Unix o, en Windows, named pipe) al que solo pueda acceder el usuario del
  sistema operativo del nodo. Las llamadas por este transporte están permitidas sin token
  (8.1). Así se puede configurar un nodo recién creado, incluida la primera lista de Roots. La
  protección es la misma que la del archivo con el seed.
- **Transporte local** (normativo):
  - **Handshake**: por el transporte local se ejecuta el mismo handshake con HELLO que
    a través de la red (3, 4). El cliente DEBERÍA comprobar el ID de par del nodo (Noise IK
    con clave estática conocida). Así advierte si otro proceso ha ocupado antes la dirección,
    y no existe un segundo camino a través de la capa de llamadas.
  - **Dirección** como Multiaddr (2): `/unix/<pfad>`. En Windows,
    `/unix/\\.\pipe\<name>` es la named pipe; al marcar se omite la `/` inicial.
  - **Derechos**: toda llamada por el transporte local está permitida, como sin control de
    acceso (8.1), también en modo cerrado (8.10, sin plazo) y para `admin.roots.*` y
    `admin.config.set` (la protección contra la toma de control solo rige a través de la red).
    Los tokens propios (`held/`), las revocaciones y el audit log se aplican como siempre.
  - **Acceso** (DEBE): únicamente el usuario del sistema operativo del nodo. En Unix, un
    socket con permisos `0600`. En Windows, una named pipe con una lista de control de acceso
    solo para el SID de este usuario (`D:P(A;;GA;;;<SID>)`) y sin clientes a través de la
    red (`PIPE_REJECT_REMOTE_CLIENTS`); el cliente DEBERÍA abrirla con
    `SECURITY_IDENTIFICATION`. Si un entorno no puede establecer la lista de control de acceso
    (Node.js), PUEDE usar la lista predeterminada, que a otros usuarios solo les permite
    leer: el nodo no envía hasta que el cliente ha escrito (Noise IK, empieza el iniciador).
  - **Doble arranque**: si la dirección ya está ocupada, el arranque del transporte local
    DEBE fallar (Windows: primera instancia con `FILE_FLAG_FIRST_PIPE_INSTANCE`).
    Un archivo de socket tras el que nadie escucha es un residuo y PUEDE eliminarse.
  - **Dirección** (predeterminada): en Windows `\\.\pipe\alligator-<peer-id als Text>`,
    en los demás casos `node.sock` en la carpeta de `node.json` (11.4). Por tanto, en Windows
    dos nodos con el mismo seed no pueden escuchar en local al mismo tiempo.
  - Las conexiones locales no tienen dirección IP: `admin.peers` muestra como `adresse` el
    texto `local`, y el audit log, `ip: null` (9.3). No cuentan para los límites por IP
    (`connectionsPerIp`, `handshakeRate`, 9.2): al transporte local solo llega el usuario del
    nodo, y una herramienta abre una conexión nueva para cada comando. `connections` y
    `handshakes` siguen aplicándose.
- **Protección contra la toma de control**: `admin.roots.*` y `admin.config.set`
  deciden quién puede llegar a obtener derechos. Por defecto, DEBEN ser accesibles únicamente
  por el transporte local. A través de la red, únicamente con `adminRemote: true`
  (11.4), y entonces solo con un token que nombre el método individualmente con `right("…")`.
  `right_prefix`, `group_right` y `group_prefix` no bastan para ello. El authorizer
  lo impone por sí mismo: para estos métodos, sin `adminRemote` toda llamada a través de
  la red se considera rechazada (`ERROR 403`), y con `adminRemote` solo vale la primera
  política de 8.5 (`right($m)`). La protección no rige en el transporte local. Los tokens de
  un Root con ámbito nunca alcanzan estos métodos (8.12).

### 11.2 Formato de texto para tokens

Para que un token llegue al holder por archivo, chat o código QR:

```
token-text = "alt1" ‖ base32(CBOR [token-bytes, ? seal, ? root-pq-key])
```

base32 como en el ID de par (RFC 4648, en minúsculas, sin padding; al leer no importa si son
mayúsculas o minúsculas). El array es el mismo que entrega `$token` (8.11).

- Perfil `classic`: solo `token-bytes`, unos 520 caracteres (con una restricción, 780).
- Perfil `pq`: con sello y clave de Root, algo menos de 9 000 caracteres. `root-pq-key` PUEDE
  faltar si el destinatario ya tiene la clave (de un token anterior del mismo Root o de la
  configuración del Root); entonces son unos 5 800 caracteres. Si falta la clave y el
  destinatario no la conoce, la obtiene con `$token`.
- Para un código QR, ambos son demasiado grandes. Para eso basta `token-bytes`; el sello y la
  clave los obtiene el destinatario del emisor o de un par con `$token`.

### 11.3 Archivo de clave del Root

Un Root tiene, como un nodo, un seed de 32 bytes. De él se derivan la clave Ed25519 y,
en el perfil `pq`, la clave ML-DSA-65 (8.1). El archivo está cifrado con una
frase de contraseña:

```
root-file = {"v": 1,
              "kdf": ["argon2id", salt: bstr .size 16, m-kib: uint, t: uint, p: uint],
              "nonce": bstr .size 24,
              "ct": bstr}           ; XChaCha20-Poly1305(clave, nonce, CBOR geheim)
geheim     = [? seed: bstr .size 32, ? mldsa-xi: bstr .size 32]
```

- Valores predeterminados de Argon2id: 64 MiB, 3 pasadas, paralelismo 1 (en Node con noble,
  unos 0,5 s). Las frases de contraseña DEBERÍAN tener al menos 12 caracteres.
- Al leer, una herramienta DEBE rechazar parámetros KDF demasiado grandes antes de calcular:
  como máximo 4 GiB (`m-kib` ≤ 4 194 304), `t` ≤ 16, `p` ≤ 8. De lo contrario, un archivo
  ajeno podría exigir una cantidad arbitraria de memoria.
- **Revocaciones del Root**: la herramienta mantiene todas las entradas firmadas (8.8) en un
  archivo junto al archivo de clave (`<datei>.revocations`, secuencia CBOR), las comprueba al
  leer y deriva de ellas la siguiente `seq`. Si se restaura una copia de seguridad más antigua,
  DEBE obtener primero las entradas de la red (`$revocations`), para que no se asigne
  `seq` dos veces. El archivo es público, pero forma parte de la copia de seguridad del Root.
- Si la parte Ed25519 está en una YubiKey, falta `seed`, y el archivo solo contiene
  `mldsa-xi`. Las YubiKeys no pueden hacer ML-DSA.
- Los Roots DEBERÍAN firmar en un equipo sin red. Los tokens, sellos y revocaciones
  se trasladan como archivo (11.2, 11.1 `admin.revocations.put`).
- Una herramienta con interfaz (p. ej. `alligator ui`) PUEDE mantener en memoria un Root
  desbloqueado, pero DEBE volver a olvidarlo tras un tiempo sin uso (la aplicación:
  15 minutos) y NO DEBE guardar la frase de contraseña. La clave permanece en el proceso
  que firma; una interfaz web solo recibe datos públicos (ID de Root, perfil,
  `root-pq-key`).

### 11.4 Configuración de un nodo

Para que `alligator` pueda configurar igual los nodos en todos los lenguajes, todas las
implementaciones leen del mismo modo el mismo archivo `node.json`. Vectores de prueba:
`vectors/config.json` (Anexo B). La biblioteca de Rust genera a partir de las mismas reglas un
JSON Schema (draft-07) (`node_config_schema`, para editores); es informativo, y la
comprobación según esta sección sigue siendo la que prevalece.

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

| Clave | Obligatoria | Por defecto | Regla |
|---|---|---|---|
| `v` | sí | – | exactamente 1 |
| `seed` | sí | – | ruta del archivo de seed |
| `appKey` | sí | – | de 1 a 256 bytes UTF-8 (4) |
| `profile` | no | `pq` | `pq` o `classic` |
| `listen` | no | `[]` | texto Multiaddr `/ip4/…`, `/ip6/…`, `/dns/…`, `/dns4/…` o `/dns6/…`, seguido de `/tcp/<port>`; desde 0.87, después opcionalmente `/ws` o `/tls/ws` y luego opcionalmente `/http-path/<pfad>` (3.1). Una entrada con `/tls/ws` (también escrita como `/wss`) necesita `ws.tls` (si no, `conflict` en esta entrada). `/ip4/0.0.0.0/…` escucha solo por IPv4, `/ip6/::/…` solo por IPv6 (desde 0.79, PLANUNG J1); para ambas familias, dos entradas, sin problema con el mismo puerto |
| `announce` | no | `null` | direcciones del record propio (2): lista de textos Multiaddr (subconjunto de 2), como máximo 16, ninguna repetida; `null` = las públicas de `listen`. En `admin.config.get`, no en `.set` |
| `mdns` | no | desactivado | mDNS en la LAN (2, desde 0.100): `true` = `{"answer": true, "ask": true}`, `false` o ausente = ambos desactivados, o un objeto con `answer` (responder a las preguntas por el ID oculto) y `ask` (preguntar por sí mismo cuando hace falta una conexión; tras una búsqueda sin respuesta, ninguna otra por el mismo par durante 10 min; tras un cambio de red, 13.1, de nuevo de inmediato); partes ausentes `false`. Errores `mdns` `type`, `mdns.<k>` `unknown`/`type`; `ask` con `metadata: 2` es un error `conflict` en `mdns`. `admin.config.get` muestra siempre el objeto; no en `.set` |
| `connect` | no | activado | Gestor de conexiones (13.1, desde 0.100): `true` o ausente = `{"pkarr": true, "lookup": true, "punch": true, "keep": []}`, `false` = el gestor no busca nada y solo intenta conectar con las indicaciones de la aplicación (desde 0.102; los tiempos de espera y los límites siguen vigentes), o un objeto con `pkarr` (consultar los relays de `pkarr`, nunca con el nivel de metadatos 2), `lookup` (`$lookup` en hasta tres pares conectados, primero los relays), `punch` (iniciar por sí mismo el hole punching, desde 0.108; solo surte efecto con `"nat": {"punch": true}`) y `keep` (pares permanentes, desde 0.102: como máximo 16, cada uno un ID de par en forma de texto o un ticket `alg1…`, ningún ID de par repetido, no el propio); partes ausentes como con `true`. Errores como en `nat`; `keep` no es una lista o una entrada no es texto `type`, no válido `format`, repetido `duplicate`, más de 16 `range`, el propio ID de par al iniciar. `admin.config.get` muestra el objeto o `false`; no en `.set` |
| `pkarr` | no | `[]` | Como máximo 8 URL de relays pkarr (`http://` o `https://`, después un host; como máximo 256 caracteres, ASCII visible sin `?` ni `#`); vacío = pkarr desactivado (2, 14.2). Con `metadata: 2` es un error (`conflict`). En `admin.config.get`, no en `.set` |
| `roots` | no | `[]` | ID de Root en forma de texto (8.11) u objetos `{"id", "scope"}` con ámbito (8.12, desde 0.96; la forma `{"id", "groups"}` de 0.82 es un error `unknown`), ningún ID repetido, tampoco en ambas formas; en el perfil `pq`, ninguno de `classic`. Errores con ruta: `roots[i]` `type`; `roots[i].id` `missing`/`format`/`profile`/`duplicate`; `roots[i].scope` `type`; clave desconocida `roots[i].x` o `roots[i].scope.x` `unknown`; `roots[i].scope.prefixes[j]` o `…groups[j]` `format`/`duplicate`, más de 32 `range` |
| `mode` | no | `closed` | `closed` u `open` (8.10) |
| `metadata` | no | `1` | nivel de metadatos 0–2 (5.3); bits 0–1 de las features en el HELLO |
| `access` | no | `null` | ruta de `access.datalog` (8.4); `null` = sin derechos de grupo locales |
| `limits` | no | 9.2 | objeto con los límites de más abajo |
| `adminRemote` | no | `false` | `true` o `false`: `admin.roots.*` y `admin.config.set` también a través de la red (11.1) |
| `trustGroupsFrom` | no | `null` | De qué Roots cree el nodo los grupos (13.5, desde 0.95): `null` = de todos los Roots en los que confía; si no, una lista de ID de Root en forma de texto (8.11), ninguno repetido, reglas de perfil como en `roots`; vacía = de ninguno. Error `trustGroupsFrom` `type` o `trustGroupsFrom[i]` `format`/`duplicate`. Una entrada que no figure en `roots` (tampoco la clave propia) está permitida, pero no cuenta para nada; `node check` advierte de ello, y también cuando hay varios Roots sin `trustGroupsFrom`. En `admin.config.get` y `.set` |
| `local` | no | `null` | transporte local (11.1): `null` = dirección predeterminada, ruta (relativa a `node.json`; en Windows con `\\.\pipe\` al principio) o `false` = desactivado |
| `load` | no | `false` | `true` o `false`: ofrecer `node.load.get` y `node.load.watch` (13.5, 14.2). En `admin.config.get`, no en `.set` |
| `nat` | no | `true` | ayuda de NAT y hole punching (13.2, 13.4): `true` (todo), `false` (nada) o por separado `{"observe", "dialback", "punch"}` con `true`/`false` cada uno, entradas ausentes `true` (desde 0.78, PLANUNG Y1–Y5). `observe` ofrece `node.nat.observed`, `dialback` `node.nat.dialback`, `punch` `node.nat.punch` y `node.nat.sync` y permite el hole punching. En la configuración comprobada, siempre como objeto. En `admin.config.get`, no en `.set` |
| `portMapping` | no | `false` | `true` o `false`: pedir al router por UPnP-IGD una redirección del puerto propio (13.2), solo para las direcciones IPv4 de `listen`. En `admin.config.get`, no en `.set` |
| `relay` | no | `{"serve": false, "use": []}` | objeto; `serve`: ofrecer `node.relay.*` a los pares con derecho; `use`: como máximo 4 direcciones de relay `…/tcp/<port>/alg-relay/<peer-id>`, ninguna repetida, en las que el nodo mantiene una reserva (13.3; también sobre WebSocket, 2). En `admin.config.get`, no en `.set` |
| `ws` | no | `{"origins": [], "trustedProxies": [], "tls": null}` | objeto (3.1, desde 0.87); las entradas ausentes reciben el valor por defecto. `origins`: como máximo 64 Origins `http://` o `https://` con host y puerto opcional, sin ruta, ninguno repetido, o exactamente `["*"]`; vacío = ningún navegador. `trustedProxies`: como máximo 16 direcciones IP o prefijos (`a.b.c.d/n`, `ip6/n`), ninguno repetido. `tls`: `null` o `{"cert": pfad, "key": pfad}` con archivos PEM, ninguno vacío. Con más precisión desde 0.88: host como en 2 (nombre DNS, IPv4 o `[IPv6]`), puerto 1–65535 sin cero inicial, longitud de prefijo 0–32 o 0–128 sin cero inicial; las entradas quedan tal como se escribieron, y «repetido» significa el mismo texto (el nodo compara `Origin` igualmente como texto, 3.1). En `admin.config.get`, no en `.set` |
| `proxy` | no | `null` | proxy HTTP para las conexiones salientes (3.1, desde 0.87): `null` = de las variables de entorno `HTTPS_PROXY`/`HTTP_PROXY` con `NO_PROXY`, `false` = ninguno, o `http://host:port` (ASCII visible, como máximo 256 caracteres; host y puerto como en `ws.origins`, desde 0.88 expresamente sin usuario y sin ruta). En `admin.config.get`, no en `.set` |
| `hw` | no | `null` | equipamiento para `node.load.*` en la forma `hw` de 13.5 (puntos: potencia de dos por 25); si no es un objeto: `type`; clave desconocida dentro: `unknown` con una ruta como `hw.cpu.smt`; cualquier otro error: `format` en `hw`. En `admin.config.get`, no en `.set` |
| `invite` | no | `null` | invitaciones (2, desde 0.83): `null` = desactivadas; si no, `{"groups": [1*16 name], "confirm": false}`: los grupos que las invitaciones pueden otorgar (ámbito del Root de invitaciones) y si cada canje debe confirmarse. Errores como en los Roots con ámbito, con las rutas `invite.groups` e `invite.groups[i]`; `confirm` no booleano `type`; otra clave `unknown`; no es un objeto, `type` en `invite`. En `admin.config.get`, no en `.set` |

| Límite | Por defecto | Rango | | Límite | Por defecto | Rango |
|---|---|---|---|---|---|---|
| `connections` | 1024 | 1–1 000 000 | | `bufferedBytes` | 8 388 608 | 65 536–2^30 |
| `connectionsPerPeer` | 4 | 1–1024 | | `tokensPerPeer` | 8 | 1–64 |
| `connectionsPerIp` | 16 | 1–65 536 | | `tokenSize` | 4096 | 256–65 536 |
| `handshakes` | 64 | 1–65 536 | | `tokenBlocks` | 8 | 1–64 |
| `handshakeRate` | 10 | 1–10 000 | | `datalogFacts` | 1000 | 1–100 000 |
| `idleTimeoutS` | 300 | 0–86 400 (0 = nunca) | | `datalogIterations` | 100 | 1–10 000 |
| `inboundCalls` | 64 | 1–4096 | | `datalogTimeMs` | 5 | 1–1000 |
| `admissionS` | 10 | 1–60 (plazo hasta la admisión, 8.10) | | `handlerTimeoutS` | 300 | 0–86 400 (0 = nunca; duración máxima, 4) |
| `dials` | 8 | 1–256 (intentos de conexión simultáneos, 13.1; desde 0.101) | | `dialsPerIp` | 10 | 1–1000 (intentos por minuto y por IP de destino; desde 0.101) |
| `keyFetchesPerIp` | 10 | 1–10 000 (obtenciones de claves estáticas por minuto y por IP, 4.1; desde 0.101) | | `holds` | 256 | 0–65 536 (`node.conn.hold` abiertos en el nodo, 13.1; 0 = ninguno; desde 0.102) |

- **Estricto**: las claves desconocidas, también en `limits`, son errores; así se detectan las
  erratas. Los valores ausentes reciben el valor por defecto.
- **Números**: números enteros dentro del rango. `1.0`, `1e3` y `6.4e1` cuentan como números
  enteros, porque JavaScript no los distingue de `1`, `1000` y `64`.
- **Direcciones**: IPv4 solo en notación de puntos sin ceros iniciales, IPv6 según RFC 4291
  sin zona (`%eth0` depende del equipo), nombres DNS formados por etiquetas con
  `A–Z a–z 0–9 -`. Puerto 0–65 535 sin ceros iniciales; 0 significa «elegido por el sistema».
- **Rutas** (`seed`, `access`, `ws.tls.cert`, `ws.tls.key`): son relativas a la carpeta de
  `node.json`.
- **Archivo de seed**: exactamente 64 caracteres hex, se permiten espacios en blanco al final.
  Las herramientas lo crean con permisos `0600` y nunca sobrescriben uno existente. En Unix, un
  nodo DEBERÍA advertir al arrancar si otros usuarios pueden leerlo.
- **Clave en el primer arranque** (desde 0.110): si al arrancar un nodo falta el archivo de seed
  y todo lo demás está libre de errores, el nodo lo crea con un seed aleatorio (`0600`, nunca
  sobre uno existente; si un segundo arranque es más rápido, vale el seed de este) y lo notifica
  a la aplicación (`newKey`), que DEBERÍA mostrarlo: es un ID de par nuevo y, si se trata de un
  nodo que ya existía, falta su carpeta. Si no se puede crear, o si existe pero no es válido,
  sigue siendo un error. Las herramientas que solo leen `node.json` (`node check`, tickets) no
  crean ninguno y notifican `seed` `missing`.
- **Errores**: un nodo lo comprueba todo antes de arrancar y notifica todos los errores a la
  vez, cada uno con ruta (`limits.tokenSize`, `roots[2]`) y código (`missing`, `type`,
  `range`, `format`, `unknown`, `duplicate`, `profile`, `conflict`), ordenados por ruta. Si hay
  algún error, no arranca.
- La clave propia pertenece implícitamente a los Roots (8.1) y no figura en `roots`.
- **Roots con ámbito** (desde 0.82): `groups` tiene de 1 a 16 nombres de grupo (8.3, no
  vacíos), ninguno repetido. Errores: falta `id` o `groups`, `missing`; no es una cadena o no
  es una lista, `type`; lista vacía o demasiado larga, `range`; nombre no válido, `format`;
  nombre repetido, `duplicate`; otra clave en el objeto, `unknown`; una entrada que no es ni
  cadena ni objeto, `type` en `roots[i]`. `id` y `groups` se comprueban de forma
  independiente: también una entrada con `groups` erróneos cuenta para `duplicate`
  y `profile` (en `roots[i]`). La configuración comprobada contiene el ID de Root en
  minúsculas y `groups` sin cambios.
- **Almacén de tokens** (DEBERÍA, 8.7): los tokens presentados se guardan en la subcarpeta
  `tokens/` junto a `node.json`, un archivo por token. Nombre: `token-ref` como 32 caracteres
  hex en minúscula. Contenido: el CBOR de la respuesta de `$token`
  (`[token-bytes, ? seal, ? root-pq-key]`). Se escribe mediante un archivo temporal y un
  cambio de nombre. Al leer, el nodo DEBE comprobar el hash y borrar una entrada
  que no corresponda. Límite superior como el de la caché de tokens (9.2); se desaloja según
  el último uso, al arrancar según la fecha de modificación de los archivos.
- **Almacén de revocaciones** (DEBERÍA, 8.8): las entradas se guardan en la subcarpeta
  `revocations/` junto a `node.json`, un archivo por Root. Nombre: `root-id` como caracteres
  hex en minúscula. Contenido: CBOR `[höchste seq, [* eintrag], lückenlose seq]`, entradas en
  orden ascendente de `seq`. Un archivo antiguo con dos elementos se considera sin huecos
  hasta 0 (el nodo vuelve a pedirlo todo una vez).
  Se escribe mediante un archivo temporal y un cambio de nombre. El archivo no es
  de confianza: al arrancar, el nodo vuelve a comprobar cada entrada (8.8) y borra las
  caducadas; antes de cada consulta vuelve a borrar las caducadas.
- **Audit log** (DEBERÍA, 9.3): subcarpeta `audit/` junto a `node.json`. Por cada día (UTC) un
  archivo `JJJJ-MM-TT` con las entradas como secuencia CBOR (`audit-entry` una tras otra),
  añadidas al final. Las log-keys (14.3) se guardan en `audit/keys` como CBOR
  `[* [beginn-ms: uint, key: bstr .size 32]]`. Para recortar, un archivo se vuelve a escribir
  mediante un archivo temporal y un cambio de nombre. Al hacer limpieza, el nodo lee cada
  archivo diario hasta la primera entrada dañada y lo vuelve a escribir sin el resto dañado;
  si no hay nada legible, lo borra.
- **Tokens propios** (DEBERÍA, 11.1): los tokens que el nodo presenta como holder se guardan en
  la subcarpeta `held/` junto a `node.json`, con nombre y contenido como en `tokens/`. Al
  arrancar los carga y comprueba el hash como allí. Un token de un Root ajeno (invitación,
  desde 0.84) tiene además al lado `held/<token-ref>.root` con el ID de Root en forma de texto
  (11.2) y un fin de línea; este archivo no es un token. Un token procedente de una invitación
  tiene además `held/<token-ref>.from` con `<peer-id> <unix-s>` y un fin de línea: el nodo que
  invita en forma de texto y cuándo llegó el token (desde 0.86, 2, PLANUNG IR5). Después, el
  nodo lo renueva; sin `.from` (p. ej. tras `admin.tokens.put`), no. Desde 0.94 siguen
  opcionalmente las líneas `devices <peer-id> …` (los demás dispositivos del nodo que invita)
  y `lost <peer-id> …` (los que estos han declarado perdidos), separados en cada caso por un
  espacio (2, PLANUNG IG3, IG8).
- **Invitaciones** (desde 0.83, 2): subcarpeta `invites/` junto a `node.json` con
  `root.seed` (seed del Root de invitaciones) y un archivo `<id>` por invitación
  (`invite-record`, Anexo C), desde 0.94 además `devices` (`invite-devices`, Anexo C: los
  dispositivos propios y los avisos aún por entregar; ausente o dañado = ninguno). Otros
  nombres que haya en ella no son registros de datos. Al arrancar con `invite`, el nodo carga
  el Root de invitaciones después del Root propio y antes de `revocations/`, para que se
  carguen las revocaciones de aquel.
- **Escritura por el nodo** (11.1): `node.json` se escribe mediante un archivo temporal y un
  cambio de nombre, sangrado con tabuladores; el orden de las claves y los espacios en
  blanco PUEDEN cambiar al hacerlo. `access.datalog` se reescribe por completo, no se
  conservan los comentarios ni el orden de las líneas. Quien modifique a mano uno de los
  archivos mientras el nodo está en ejecución DEBERÍA reiniciarlo después; si el nodo
  escribe entretanto, gana el último que escribe.
- **Arranque** (DEBERÍA): un nodo no acepta conexiones hasta que su control de acceso está
  completo, en este orden: authorizer con los Roots de `roots` y el Root propio
  (8.1), derechos de grupo locales de `access`; después cargar `revocations/` para todos esos
  Roots (8.8) e incorporar los ID de revocación al authorizer; después `tokens/` y
  `held/`.
  Los archivos de `revocations/` de un Root que ya no figura en `roots` permanecen,
  pero no se cargan (por si el Root regresa); se borran después de `until`, como todas
  las entradas.
- **Claves ML-DSA de los Roots** (perfil `pq`): `roots` solo contiene ID de Root. La clave
  pública ML-DSA-65 (`root-pq-key`, 8.11) la toma un nodo del primer token válido del Root
  o de `admin.roots.add` y la guarda como `roots/<root-id hex>.pq` junto a `node.json`. Hasta
  entonces no puede comprobar las revocaciones de ese Root y las rechaza con `root`.
  `admin.roots.add` con `root-pq-key` para un Root ya conocido al que todavía le falta la clave
  DEBE incorporar la clave de inmediato y comprobar las entradas en espera, no solo en el
  siguiente arranque.
  Al arrancar lee los archivos `.pq` antes de cargar `revocations/`. Si falta alguno, las
  entradas guardadas de ese Root quedan sin comprobar (el archivo no se sobrescribe) y se
  comprueban en cuanto se conoce la clave; sus ID de revocación pasan entonces de inmediato
  al authorizer, incluso antes de que el token que trajo la clave admita a un par.
- **Transporte local** (11.1): un nodo de `node.json` escucha además en la dirección de
  `local`; si no se indica, en la dirección predeterminada (en Windows
  `\\.\pipe\alligator-<peer-id>`, en los demás casos `node.sock` junto a `node.json`). Con
  `false` no escucha en local; `alligator` se conecta entonces solo a través de la red.
  Una ruta vacía es `format`, otro tipo `type`. `local` figura en
  `admin.config.get`, pero no en `admin.config.set` (de lo contrario, un error podría cortar
  el acceso local).
- `admin.config.get` entrega estos valores, `admin.config.set` comprueba según las mismas
  reglas (11.1).

### 11.5 Actualizaciones y arranque de la aplicación

La aplicación de escritorio (`alligator ui`) obtiene las actualizaciones por sí misma; se
firman como las revocaciones (8.8) por un **Root de release**, un archivo de Root corriente
(11.3). DEBERÍA ser un Root propio, no el Root de una red.

- **Manifiesto**: `update-payload` (Anexo C) con ID de Root, versión `MAJOR.MINOR.PATCH`,
  fecha (segundos Unix), texto y, por cada destino (`windows-x86_64`, `macos-aarch64`,
  `linux-x86_64`, …), dirección, SHA-256 y tamaño del instalador. Firmado como una
  revocación: `classic` `COSE_Sign1` con Ed25519, `pq` `COSE_Sign` con Ed25519 y
  ML-DSA-65; `external_aad = "alligator/2 update"`. Por eso una revocación no es una
  actualización, ni viceversa. Como máximo 64 KB; el instalador, como máximo 256 MB.
- **Ancla de confianza**: ID de Root y, en el perfil `pq`, la clave ML-DSA del Root de release
  (que DEBE corresponder al ID de Root). Incorporada al compilar (`ALLIGATOR_UPDATE_URL`,
  `ALLIGATOR_UPDATE_ROOT`, `ALLIGATOR_UPDATE_ROOT_PQ_KEY`) o configurada en la aplicación
  a partir del archivo de `alligator release trust` (`update.json` en la carpeta de
  configuración de la aplicación; prevalece sobre la incorporada).
- **La aplicación acepta una actualización únicamente** si la firma corresponde al ancla de
  confianza, la versión es estrictamente mayor que la propia (sin volver a versiones
  anteriores) y el instalador descargado tiene exactamente el tamaño y el SHA-256 del
  manifiesto. En otro caso no instala nada. Como la firma protege el contenido, basta con
  `http://` o una ruta local (recurso compartido en la LAN); `https://` llega con TLS. Quien
  controle la conexión solo puede retener actualizaciones, no falsificarlas.
- **Instalación** (Windows): la aplicación detiene los nodos que arrancó, inicia el
  instalador NSIS con `/P /UPDATE /R` (pasivo, como actualización, reiniciar después) y
  se cierra. En otros sistemas abre el instalador para el usuario.
- **Firma**: `alligator release sign --version 1.2.3 --installer [ziel=]datei…
  [--base-url http://…/]`, comprobar con `release show`, ancla de confianza con
  `release trust`.
- **El inicio al iniciar sesión** se puede desactivar y está desactivado por defecto: en
  Windows el valor `Alligator` en `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, en
  macOS un LaunchAgent, en Linux una entrada en `~/.config/autostart`. Iniciada así
  (`--autostart`), la aplicación solo muestra el icono en el área de notificación. Los nodos
  con «Iniciar con la aplicación» („Mit der App starten“; lista `autostart-nodes.json` en la
  carpeta de configuración) los arranca en cada inicio.
- **Procesos hijos**: los engines que `alligator run` o la aplicación arrancan como procesos
  propios (`node`, `go`) terminan con ellos, también tras un fallo (Windows: objeto job con
  `KILL_ON_JOB_CLOSE`; Linux y macOS, pendientes).

## 12. Workflows (opcional, aún sin decidir)

> **Estado:** Esta sección es un borrador. Todavía está abierto si un sistema de flows
> tiene sentido. Los workflows solo se apoyan en el protocolo y no cambian nada en el
> wire format; una implementación de Alligator v2 NO ESTÁ OBLIGADA a ofrecerlos. Si
> se construye un sistema de flows, se aplica esta sección.

Un **workflow** («flow») combina métodos que ya existen en la red en un método nuevo.
Para sus llamantes es un método corriente. Un nodo con motor de flows, el
**host de flows**, lo ejecuta llamando él mismo a los métodos de otros nodos. El
protocolo de wire no cambia para ello.

```
Llamante ──CALL flow.bestellung──▶ Host de flows ──CALL lager.reservieren──▶ Nodo A
                                       │         ──CALL preis.berechnen───▶ Nodo B
         ◀──────DONE (resultado)───────┘
```

### 12.1 Documento de flow

```
flow = {"name": tstr,                    ; el método se llama entonces flow.<name>
        "kind": 0..3,
        ? "desc": tstr,
        "args": schema, "result": schema, ; como en 7.2
        ? "item": schema, ? "input": schema,
        "steps": {+ step-id => step},
        "result-expr": cel,               ; resultado del flow
        ? "layout": any}                  ; posiciones en el editor, no forma parte del hash
step = {"call": [[+ peer-id], methode: tstr],
        "args": cel,                       ; debe dar como resultado un array
        ? "if": cel,                       ; ejecutar el paso solo si es verdadero
        ? "each": cel,                     ; por cada elemento de una lista o del flujo de entrada
        ? "out": bool,                     ; los resultados son items del flujo de salida
        ? "timeout-ms": uint, ? "retry": 0..5,
        ? "fallback": cel}                 ; valor sustitutivo si el paso falla
step-id = tstr                             ; letras, dígitos, _
cel     = tstr                             ; expresión en CEL
```

- El flow se codifica de forma determinista (5.4); `flow-hash =
  BLAKE2s-256(Bytes ohne "layout")[0..16]` es su versión.
- Las **expresiones** están escritas en **CEL** (Common Expression Language). CEL no es
  Turing-completo, se ejecuta aislado y tiene un límite de coste. Están disponibles:
  `args` (argumentos del flow), `steps.<id>.result`, `steps.<id>.items` (items de un
  flujo de salida, como lista), `item` (dentro de `each`), `input` (flujo de entrada,
  solo en `each`) y `caller` (ID de par del llamante como bytes).
- **Orden**: Un paso depende de todos los pasos que sus expresiones usan a través de
  `steps.<id>`. Los ciclos son un error. Los pasos independientes se ejecutan en paralelo.
- **Destino**: Los ID de par de `call` se prueban por orden. Se pasa al siguiente
  cuando la conexión falla o la llamada termina con 404, 429, 500 o 502.
- Un flow con kind 2 tiene como máximo un paso con `"out": true`.

### 12.2 Despliegue

- El admin envía el flow al host de flows con `admin.flows.put`. El host DEBE comprobarlo
  antes de guardarlo: esquema, ciclos, expresiones CEL compilables, límites (12.4).
- Después, el host lo ofrece como método `flow.<name>`. Este recibe un ID nuevo
  (añadido al final, 7), el manifiesto un hash nuevo y `$describe` los esquemas del
  flow. Si se sustituye un flow, conserva su ID.
- Un flow NO DEBE llamar a métodos `$`, métodos `admin.` ni métodos `flow.`. Esto
  impide bucles a través de varios hosts y el uso indebido de un flow para la
  administración. Los flows anidados están previstos para una versión posterior.

### 12.3 Derechos

- **Llamar al flow** requiere un derecho corriente en el host, p. ej.
  `right("flow.bestellung")`.
- **El flow** llama a los métodos con la identidad del host. Para ello, el host necesita
  un token con exactamente estos derechos (**token de flow**). El admin los deduce del
  flow al desplegarlo y hace que el root emita el token, con
  `right(...)` por cada método llamado y una restricción a los nodos de destino:
  `check if node($n), {hex:…, hex:…}.contains($n);`.
- Quien puede llamar al flow desencadena con ello los métodos que hay detrás, pero solo
  tal como el flow lo determina (como un procedimiento almacenado). Las herramientas
  DEBEN mostrar al desplegar qué derechos transmite un flow de esta manera.
- Seguir llamando en nombre del llamante original solo sería posible con bloques de
  terceros (Datalog v3.2). Estos no están permitidos en v2.0 (8.2). En su lugar, el
  host DEBE registrar cada ejecución, junto con el llamante, en el registro de auditoría.

### 12.4 Ejecución y límites

- Si un paso falla y no tiene `fallback`, el flow termina con `ERROR`: el código
  del paso en caso de 4xx, en otro caso 500; el mensaje indica el `step-id`.
- Si el llamante cancela (499), el host DEBE cancelar con 499 todas las subllamadas en
  curso.
- Límites por ejecución (recomendaciones, sección 9.2): 100 pasos, 60 s de tiempo de
  ejecución, 16 subllamadas simultáneas, 8 MB de datos intermedios, 10 000 unidades de
  coste por expresión CEL. Si se supera alguno, la ejecución termina con `ERROR 500`.
- Una ejecución solo vive mientras dura la llamada. Los workflows de larga duración con
  estado almacenado, los disparadores por calendario y el código propio en los pasos
  están previstos para versiones posteriores.

## 13. Establecimiento de la conexión, NAT traversal y balanceo de carga

Estos componentes se apoyan en el protocolo: llamadas, flujos, tokens y
registros de direcciones. No necesitan tipos de frame nuevos.

### 13.1 Gestor de conexiones

Toda implementación DEBERÍA ofrecer un gestor de conexiones. La aplicación solo indica
un ID de par; el gestor encuentra las direcciones, establece la conexión, la mantiene y la
vuelve a establecer. Pertenece al nodo en ejecución: todas las conexiones del nodo, propias y
aceptadas, están en un pool por ID de par; cuál de ellas es la preferida lo establece 5.2.

| TS | Go | Rust | Qué hace |
|---|---|---|---|
| `nodeConnect` | `NodeConnect` | `node_connect` | devuelve la conexión preferida con un ID de par o establece una; opcionalmente, con direcciones como indicaciones y con un plazo propio |
| `nodeCall` | `NodeCall` | `node_call` | lo mismo y, por ella, una llamada (kind 0) por el nombre |
| `nodeDial` | `NodeDial` | `node_dial` | marca solo las direcciones indicadas, sin búsqueda, sin tiempo de espera y sin los límites de intentos; la conexión entra en el pool |
| `onPeer` | `OnPeer` | `on_peer` | opción al arrancar el nodo: notifica cada cambio de estado de un par |

- **Desarrollo** de `nodeConnect`:
  1. Si hay una conexión preferida abierta (5.2), esta es de inmediato el resultado.
  2. Si ya hay un establecimiento en curso con este par, todos esperan a ese mismo. Por cada
     par hay como máximo uno en curso.
  3. Si todavía corre el tiempo de espera tras un establecimiento fallido y no hay
     indicaciones nuevas, llega de inmediato el error `backoff` (más abajo).
  4. En los demás casos, el gestor consulta todas las fuentes a la vez y marca en cuanto está
     disponible la primera dirección. El establecimiento completo tiene un plazo de 15 s.

  El establecimiento, en su conjunto, fracasa si no hay ninguna dirección, si fracasan
  todos los intentos individuales, si vence el plazo o si se ha alcanzado un límite de
  conexiones (`limit`, 9.2).
- **Fuentes** (desde 0.100). Todas empiezan de inmediato y no se esperan unas a otras; cada
  dirección entra en la carrera en curso en cuanto está disponible:
  1. indicaciones: direcciones que indica la aplicación o las de un ticket de
     `connect.keep`,
  2. la libreta de direcciones (2),
  3. mDNS, solo con `mdns.ask` (11.4), como máximo 3 s; con moderación según 2,
  4. pkarr en los relays de `pkarr`, solo con `connect.pkarr` y no en el nivel de metadatos 2,
     como máximo 5 s por relay,
  5. `$lookup` (7.1), solo con `connect.lookup`, en hasta 3 pares conectados: primero los
     relays de `relay.use`, después las conexiones más antiguas, nunca por el transporte
     local, como máximo 5 s por par. Un record encontrado pasa a la libreta de direcciones.

  Las direcciones de la libreta de direcciones, de pkarr y de `$lookup` se filtran como las
  ajenas (2); las indicaciones, no.
- **Carrera** (desde 0.100, «Happy Eyeballs» según 2, con direcciones que se van sumando): Las
  direcciones aún no iniciadas esperan en cinco clases; la menor va primero:

  | Clase | Direcciones |
  |---|---|
  | 0 | indicaciones directas, en su orden |
  | 1 | LAN: todas las no públicas, también loopback y rutas locales |
  | 2 | las demás directas |
  | 3 | a través de un relay con el que ya hay una conexión abierta |
  | 4 | a través de otros relays |

  En las clases 1 a 4 va primero IPv6 y después se alternan IPv4 e IPv6. El intento i comienza
  250 ms después del intento i−1, o de inmediato si ya no hay ninguno en curso. Un intento a
  través de un relay comienza como muy pronto 500 ms después del primero directo. Gana el
  primer handshake completo.
- **Compartir la conexión con el relay**: Para un camino a través de un relay, el gestor toma
  una conexión abierta con ese relay, también la de la reserva (13.3). Si tiene que abrir una
  expresamente para ello, la cierra de forma ordenada (`$goaway`, motivo 0) en cuanto termina
  la última conexión interna que pasa por ella.
- **Primer mensaje**: En toda conexión que ha marcado él mismo, el nodo llama a `$manifest`
  justo después del handshake. De todos modos lo necesita para las llamadas por el nombre, y
  un respondedor en modo cerrado puede, después de recibirlo, enviar frames y obtener los
  tokens, en lugar de cortar la conexión al vencer el plazo (4, 8.10).
- **Estados** de un par, tal como los nombran `onPeer` y `admin.status` (`keep`, Anexo C):

  | Estado | Significado |
  |---|---|
  | `idle` | sin conexión, sin establecimiento en curso, sin tiempo de espera |
  | `connecting` | ninguna conexión utilizable, un establecimiento en curso |
  | `direct` | la conexión preferida es directa |
  | `relayed` | la conexión preferida pasa por un relay |
  | `punching` | como `relayed`, con hole punching (13.4) en curso |
  | `backoff` | el último establecimiento ha fracasado, corre el tiempo de espera |
  | `closing` | la última conexión se está desmantelando (6.6) y no hay otra |
- **Reconexión**: El tiempo de espera entre intentos al mismo par crece
  exponencialmente (1 s, 2 s, 4 s … como máximo 5 min) con ±20 % de aleatoriedad. Tras
  un éxito vuelve a empezar en 1 s. Empieza tras un establecimiento fallido, no tras el
  fin de una conexión. Mientras corre, el gestor no intenta conectar con este par: quien lo
  necesite recibe al instante el error `backoff` con el tiempo restante, sin tráfico de red.
  Nuevas indicaciones lo anulan (desde 0.101): una dirección de la aplicación que no estaba
  en el último intento, un record del par con un `seq` mayor o un cambio de red (desde
  0.109). También le pone fin cualquier conexión con este par, sea cual sea el lado que ha
  marcado. No cuentan como establecimiento fallido la cancelación por parte de la
  aplicación, la terminación del nodo ni `limit`.
- **Reintentar llamadas**: `nodeCall` reintenta exactamente una vez y solo tras `421` (6.4),
  porque entonces es seguro que el handler no se ha ejecutado; el reintento va por otra
  conexión. Las llamadas abiertas de una conexión interrumpida terminan localmente con `502`
  (5.1) y no se reintentan: el gestor no sabe si el handler se ha ejecutado. Eso lo decide la
  aplicación, p. ej. según `"idempotent": true` en `$describe` (7.2).
- **Pares permanentes** (desde 0.102): El gestor establece al iniciar los pares de
  `connect.keep` (11.4, ID de par o ticket cuyas direcciones son indicaciones) y los
  mantiene. Si la conexión termina sin `$goaway` o tras la inactividad (motivo 1), la
  restablece tras 1 s ±20 %, tras un `$goaway` por otro motivo de inmediato. Un `$goaway` por
  un límite (motivo 3) cuenta como un establecimiento fallido; después la restablece en
  cuanto termina el tiempo de espera. Nadie tiene que pedirlo. Los relays de `relay.use` los
  mantiene el nodo mientras tenga una reserva en ellos (13.3); la conexión de la reserva
  viene del gestor, y si desaparece (`$goaway`, p. ej. como conexión duplicada según 5.2),
  el nodo vuelve a reservar de inmediato a través de la preferida. Todas las demás
  conexiones se crean bajo demanda y se cierran tras el tiempo de espera por inactividad (9.2).
- **Mantener sin bytes** (desde 0.102): Para que el otro lado no cierre una conexión
  mantenida tras su tiempo de espera por inactividad, quien la mantiene llama a
  **`node.conn.hold`** (ID 82, kind 2, `[]`, sin items, resultado `null`). La llamada sigue
  abierta hasta que un lado la termina o dice `$goaway`; según 9.2, una llamada abierta
  significa que la conexión no está inactiva. No provoca ningún `$ping` (5): en reposo no pasa
  nada por la conexión; un par muerto lo detecta el keepalive del transporte, un programa
  colgado solo la siguiente llamada real. `node.conn.hold` no necesita ningún derecho (como
  `node.nat.*`), en modo cerrado solo tras la admisión (8.10). Como máximo uno por conexión y
  `limits.holds` (256 por defecto) en el nodo; si no, `ERROR 429`, y entonces el gestor
  mantiene la conexión sin él y la restablece tras la inactividad.
- **Directo en lugar de relay** (desde 0.108): Si en el establecimiento gana un camino a
  través de un relay, los intentos directos ya iniciados continúan hasta su plazo de
  handshake; si uno tiene éxito, pasa a ser el preferido, y la conexión a través del relay
  termina con `$goaway` (motivo 4). Si la conexión preferida con un par pasa por un relay, el
  nodo es en ella el iniciador y el otro lado ofrece `node.nat.punch`, el gestor inicia por sí
  mismo el hole punching (13.4), siempre que rijan `"nat": {"punch": true}` y
  `"connect": {"punch": true}`. Solo lo activa el iniciador, para que no hagan hole punching
  los dos a la vez. Si fracasa (3 intentos), el nodo espera 30 min con ese par y, tras cada
  nuevo fracaso, el doble, hasta 24 h como máximo, sin aleatoriedad. Con un par permanente que
  sigue conectado a través del relay, vuelve a intentarlo por sí mismo al acabar la espera; con
  los demás, en su próxima conexión a través de un relay. Un cambio de red y un éxito con el
  par ponen a cero el tiempo de espera. Así, detrás de un NAT simétrico, después del primer
  día un nodo lo intenta aproximadamente una vez al día por cada par.
- **Desactivar** (desde 0.102): Con `"connect": false` el gestor no busca direcciones: usa
  una conexión existente o solo intenta conectar con las indicaciones de la aplicación.
  En ese caso no hay pares permanentes, y tampoco activa por sí mismo el hole punching.
  Los tiempos de espera, los límites, `$goaway` y las reservas en los relays (13.3) siguen
  vigentes.
- **Cambio de red** (desde 0.109): El nodo lee cada 30 s las direcciones de sus interfaces,
  sin tráfico de red. Un cambio es un conjunto distinto de direcciones (el orden no cuenta)
  que sigue vigente en la lectura siguiente, o bien que todas las conexiones directas a través
  de la red se pierdan en 5 s (al menos dos, sin `$goaway`). Entonces: un nuevo record propio
  con un `seq` mayor, también si las direcciones son las mismas; volver a comprobar de
  inmediato la alcanzabilidad (13.2, hasta entonces `unknown`); volver a publicar en pkarr; las
  reservas en espera en los relays, de inmediato, con el tiempo de espera más corto;
  todos los tiempos de espera, a cero (también los del hole punching y de la búsqueda mDNS);
  volver a establecer de inmediato los pares permanentes, también junto a una conexión abierta.
  Las respuestas mDNS indican de todos modos las direcciones actuales. Las conexiones
  existentes permanecen mientras sigan vivas; la reconexión las sustituye según 5.2. Lo que
  está desactivado permanece en silencio. Para que una red inestable no desencadene una cadena
  de reconexiones, el nodo actúa como máximo una vez por periodo de bloqueo: 60 s tras un
  cambio, duplicado con cada nuevo cambio hasta 30 min y, tras otros 30 min sin cambios, de
  nuevo 60 s.
- Límites en la sección 9.2 (intentos simultáneos, intentos por IP de destino).

### 13.2 Comprobar la alcanzabilidad

Un nodo DEBERÍA saber si otros pueden alcanzarlo directamente y publicar únicamente
direcciones que funcionen.

1. **Mapeo de puertos**: El nodo PUEDE pedir al router una apertura de puerto mediante
   UPnP-IGD, NAT-PMP o PCP. Desde 0.76 (PLANUNG D7) solo con `"portMapping": true`
   (desactivado por defecto, porque modifica el router) y solo mediante UPnP-IGD: puerto
   externo = puerto propio de escucha, duración 1 h, renovado a los 30 min, buscado de
   nuevo 5 min después de un fallo, plazo de 5 s por petición. La dirección externa es un
   candidato de la comprobación (E2) y no entra en el registro hasta después de las
   llamadas de vuelta. Al terminar, el nodo borra las redirecciones (`stop_node` en Rust,
   `CloseNode` en Go, `close` en TS; `alligator run` con Ctrl+C). NAT-PMP y PCP más
   adelante: en A.3 falta para ello una biblioteca de Rust, y las bibliotecas estándar no
   proporcionan la dirección del router. El mapeo de puertos se aplica solo a IPv4 (desde
   0.79, PLANUNG J4): para IPv6 el nodo no pide al router una apertura (ni pinhole PCP ni
   `AddPinhole` de UPnP-IGD), porque abre el puerto a toda Internet y el hole punching
   detrás de un firewall IPv6 suele tener éxito (13.4); quien necesite que un nodo sea
   alcanzable de forma permanente abre el puerto a mano en el router.
2. **`node.nat.observed`** (ID 59, kind 0, `[]` → `multiaddr / null`): devuelve la
   dirección desde la que llega la conexión del llamante, tal como la ve el nodo:
   `/ip4/…/tcp/…` o `/ip6/…/tcp/…` (IPv4 en IPv6 como `ip4`); por el transporte local
   `null`. Por WebSocket, la dirección de la conexión TCP; detrás de un proxy de
   `ws.trustedProxies`, `null` (puerto desconocido, 3.1). Con argumentos, `400`.
3. **`node.nat.dialback`** (ID 60, kind 0, `[multiaddr]` → `bool`): El llamado marca la
   dirección con su propia identidad e intenta un handshake con el ID de par del
   llamante (en el perfil pq, obteniendo la clave estática, 4.1), plazo de 5 s. `true`
   si tiene éxito; después cierra la sonda de inmediato, sin llamar a nada.
   - Solo se permiten `ip4` o `ip6` con `tcp`, en otro caso `ERROR 400` (sin DNS: el
     nombre podría apuntar a otro sitio).
   - El llamado DEBE rechazar (`ERROR 403`) si la IP de la dirección no es la IP desde
     la que llega la llamada; por el transporte local, siempre. De lo contrario, el
     método podría usarse indebidamente para hacer que se marquen equipos ajenos.
   - Como máximo 4 pruebas por minuto y llamante, la misma dirección como máximo 1 vez, y
     como máximo 4 a la vez en el nodo (9.2), en otro caso `ERROR 429` (0.72: un nodo con
     IPv4 e IPv6 o con varios puertos necesita varias pruebas por ayudante). Solo se
     contabiliza después de las comprobaciones; `400` y `403` no consumen nada.
4. El nodo pregunta al menos a 3 pares distintos. Decide la mayoría:
   **público** (publicar direcciones directas), **privado** (reservar un relay, publicar
   la dirección del relay) o **desconocido** (ambos). En detalle (0.72, PLANUNG E1–E5):
   - Los **ayudantes** son pares conectados cuyo manifiesto contiene `node.nat.dialback`,
     uno por cada ID de par. El nodo comprueba en cuanto hay por primera vez 3 ayudantes,
     después cada 30 min, tras el resultado `unknown` ya a los 5 min y tras un cambio de red
     (13.1) de inmediato. Sin conexiones no pregunta a nadie (0 bytes).
   - **Candidatos** (como máximo 8): las direcciones TCP públicas del registro propio y
     cada IP pública de `node.nat.observed` con cada puerto TCP propio de la misma
     familia en el que el nodo escucha (el puerto observado pertenece a la conexión
     saliente y no cuenta; familia desde 0.79, PLANUNG J6).
   - El nodo pide `node.nat.observed` a todos los ayudantes (como máximo 8). Por cada
     candidato, hasta 3 ayudantes llaman a la vez a `node.nat.dialback` (plazo de 10 s),
     y únicamente aquellos que lo ven desde la IP del candidato; los demás responderían
     con `403`. Si menos de 2 ayudantes lo ven desde esa IP, el candidato no se comprueba
     (desde 0.79, PLANUNG J5: un nodo con IPv4 e IPv6 está conectado con unos ayudantes
     por una familia y con otros por la otra). 2 veces `true`: alcanzable; 2 veces
     `false`: no alcanzable; en otro caso, sin determinar. Los errores no cuentan.
     Estado: `public` si algún candidato es alcanzable; `private` si se comprobó al menos
     uno y ninguno de los comprobados es alcanzable; en otro caso, `unknown`.
   - **Registro**: sin `announce`, las direcciones anteriores menos las no alcanzables,
     más los candidatos alcanzables (como máximo 16). Con `announce`, el registro queda
     como está configurado. `admin.status` muestra `reach` y `addresses` (anexo C).

Los métodos `node.nat.*` puede llamarlos todo par admitido (8.10), sin un derecho propio;
igualmente `node.invite.renew` (2, desde 0.86), `node.devices.*` y `node.invite.gone` (2,
desde 0.94; comprueban ellos mismos al llamante).
Un nodo los ofrece mientras `"nat"` en `node.json` no los desactive (11.4: por completo con
`false` o individualmente con `observe`, `dialback`, `punch`); en otro caso faltan en el
manifiesto (`404`). Los interruptores solo regulan lo que el nodo ofrece y hace él mismo;
preguntar a otros por su propia dirección puede siempre. Hasta 0.70 se llamaban
`nat.*` y `relay.*`; sin embargo, desde 0.64 solo pertenecen al nodo los nombres
con `admin.` y `node.` (7.1), por lo que todos los métodos de 13.2–13.4 llevan el prefijo
`node.` (PLANUNG N1).

### 13.3 Relay

Un nodo alcanzable públicamente PUEDE servir de relay si en `node.json` figura
`"relay": {"serve": true}` (11.4); en otro caso faltan los tres métodos (`404`). ID
predeterminados 63, 64 y 65 (61 y 62 son para `node.nat.punch` y `node.nat.sync`).

| Método | kind | Argumentos | Items o resultado |
|---|---|---|---|
| `node.relay.reserve` | 2 | `[]` | Items: `[conn-id: uint, von: peer-id]` por cada petición de conexión; la llamada permanece abierta mientras la reserva sea válida |
| `node.relay.connect` | 3 | `[ziel: peer-id]` | Items en ambos sentidos: `bstr` con los bytes de la conexión interna |
| `node.relay.accept` | 3 | `[conn-id]` | como `node.relay.connect` |

```
A ──relay.connect(B)──▶ Relay ──Item [conn-id, A]──▶ B   (B mantiene abierto relay.reserve)
                        Relay ◀──relay.accept(conn-id)── B
A ◀════════ conexión interna Alligator v2, cifrada de extremo a extremo ════════▶ B
```

- El relay une las dos llamadas dúplex y reenvía los items sin modificarlos. Los items
  de una llamada dúplex forman juntos un **flujo de bytes** en el sentido de la
  sección 3. Sobre él discurre una **conexión interna Alligator v2 completa** con
  handshake propio (A es el iniciador), protección PQ y padding. El relay solo ve bytes
  cifrados, sus tamaños y momentos, y quién está conectado con quién.
- **Reserva**: una por ID de par; una nueva sustituye a la antigua, que termina con `DONE`
  (resultado `null`), igual que al cabo de 1 h (9.2). El nodo la renueva. El
  **primer item** `[0, Peer-ID des Inhabers]` confirma la reserva (desde 0.74); el
  conn-id 0 no aparece nunca en otro caso.
- Si el destino no tiene ninguna reserva o no acepta en un plazo de 10 s,
  `node.relay.connect` termina con `ERROR 503`; hacia uno mismo, con `ERROR 400`.
- `node.relay.accept` solo acepta una petición dirigida a la reserva propia, y solo una
  vez; en otro caso `ERROR 404` (no revela si el número existe).
- **Reenvío**: Los items DEBEN ser `bstr`, en otro caso `ERROR 400`. Si un lado termina
  (`DONE` de su entrada, cancelación, error, conexión perdida), el otro termina también:
  normalmente con `DONE` y `null`, en otro caso con `ERROR 503`.
- **Flujo de bytes**: Los lados cortan sus bytes en items de 16 KiB como máximo. Un
  **`bstr` vacío termina un sentido** (cierre a medias como FIN en TCP), para que el
  cierre ordenado (6.6) funcione también a través del relay. Quien ha enviado su final y
  ha recibido el del otro lado cierra su entrada con `DONE`. El relay reenvía los items
  vacíos.
- **Conexión interna**: El destino la acepta como una por TCP (límites de 9.2, admisión,
  derechos, auditoría), pero sin dirección IP y sin la confianza del transporte local:
  `node.nat.observed` responde `null`, `node.nat.dialback` `ERROR 403`. La vitalidad (4)
  se aplica tanto dentro como fuera.
- `node.relay.*` requiere un derecho en el relay (p. ej. `right_prefix("node.relay.")`),
  porque un relay cuesta ancho de banda.
- Un nodo solo usa relays de su lista configurada (14.2). Un relay no almacena registros
  de conexiones, solo contadores sin ID de par (14.3).
- Un nodo detrás de NAT DEBERÍA enviar keepalives TCP en la conexión con el relay
  (recomendado cada 60–120 s) para que la asignación NAT no caduque. Esto cuesta unos
  80–160 KB al día, solo para esta conexión.
- **Dirección de relay** en el registro de direcciones: `<Multiaddr des
  Relays>/alg-relay/<Peer-ID des Relays>`, con el código de protocolo multiaddr
  `0x300003` (uso privado). El destino es el ID de par del registro.
- Sobrecarga por paquete interno: unos 25 bytes (cabecera del item y marco exterior).

**Usar relays** (desde 0.74, PLANUNG U1–U8):
- En `node.json` figuran bajo `"relay": {"use": [...]}` como máximo 4 direcciones de
  relay (11.4). El nodo mantiene una reserva en cada uno mientras no se considere
  **público** (13.2: en los estados `private` y `unknown`); si pasa a ser público, las
  termina.
- La conexión para ello viene del gestor de conexiones (13.1, desde 0.102): una abierta con
  ese relay o una nueva (ID de par de la dirección, tokens propios de `held/` con
  `node.relay.reserve` y `node.relay.accept`). Si la reserva termina al cabo de 1 h, por
  sustitución o porque la conexión dice `$goaway`, reserva de nuevo de inmediato, a través de
  la que sea entonces la preferida; tras errores (también `403`), al cabo de 10 s, y luego el
  doble cada vez hasta 5 min, siempre con ±20 % de aleatoriedad.
- Trata las conexiones aceptadas como las entrantes por TCP; `admin.peers` muestra
  `relay` como dirección.
- **Registro**: Sin `announce`, tras las direcciones directas (13.2) figuran las
  direcciones de los relays con reserva mantenida, en total como máximo 16. Con
  `announce`, el registro queda como está configurado.
- **Marcar** a través de una dirección de relay: conexión con el relay,
  `node.relay.connect` con el ID de par del destino, y dentro la conexión interna. Varias
  conexiones internas comparten la conexión con el relay; esta solo se cierra si se abrió
  expresamente para ello (13.1). Quien marca aporta sus propios tokens para el relay.

### 13.4 Hole punching

Si ambos pares están detrás de NAT, primero se conectan a través de un relay. Después, a
través de la conexión interna, intentan una directa; el gestor de conexiones lo inicia por sí
mismo (13.1, desde 0.108):

1. A llama a `node.nat.punch` en B (ID 61, kind 0, `[[* multiaddr]]` → `[* multiaddr]`):
   A envía sus candidatos y B responde con los suyos. A mide de paso el tiempo de ida y
   vuelta `RTT`.
2. A envía `node.nat.sync` como `NOTIFY` (ID 62, kind 4, `[]`). B marca de inmediato todos
   los candidatos de A; A espera `RTT/2` y entonces marca todos los de B; plazo de 5 s.
3. Ambos marcan desde el puerto en el que escuchan (TCP simultaneous open, con
   `SO_REUSEADDR`, en Unix también `SO_REUSEPORT`; el socket de escucha lo recibe
   igualmente).
4. En cada conexión nueva, A es el iniciador Noise y B el responder, tanto si ha surgido
   por simultaneous open, porque marcó A o al escuchar: si el socket de escucha de A
   acepta durante el intento una conexión de un candidato de B, esta pasa al intento. B
   trata cada conexión nueva como una entrante por TCP (9.2). Gana el primer handshake
   completo y A cierra las demás. A partir de entonces, las llamadas nuevas van
   directas; la conexión a través del relay termina según 5.2 con `$goaway` (motivo 4) en
   cuanto está vacía. Tras 3 intentos fallidos se sigue con el relay.

Reglas (desde 0.75, PLANUNG P1–P9):
- Ambos métodos sin derecho, como los demás `node.nat.*` (13.2), pero solo a través de una
  conexión sin dirección IP (relay); por TCP, `403`. Los ofrecen los nodos con `"nat"` y
  `punch` activados (predeterminado) y al menos una dirección TCP de escucha. Con
  `"punch": false`, el nodo tampoco intenta él mismo el hole punching (error «no está
  listo» („nicht bereit“)).
- **Candidatos**: como máximo 8 por lado, solo `ip4`/`ip6` con `tcp`: las direcciones de
  escucha propias (con `0.0.0.0`/`::`, las de las interfaces) y cada IP pública observada
  (13.2) con cada puerto propio. Sin multicast, link-local, direcciones no especificadas
  ni puerto 0; **loopback solo si el propio nodo escucha únicamente en loopback**, para que
  nadie pueda hacer que un nodo marque sus servicios locales. Una lista vacía, más de 8
  entradas u otras formas dan `400`.
- **Límites**: por llamante, como máximo 3 `node.nat.punch` por minuto; en el nodo, como
  máximo 4 intentos en curso, en otro caso `429`. `node.nat.sync` solo es válido dentro de
  los 10 s siguientes al último `node.nat.punch` del mismo llamante por la misma conexión;
  en otro caso se descarta.
- **Activación** (desde 0.108): El gestor de conexiones lo activa por sí mismo (13.1). Una
  aplicación también puede hacerlo ella misma, con `nodeHolePunch` (TS), `HolePunch` (Go) o
  `node_hole_punch` (Rust) para una conexión a través de un relay. En ese caso fija
  `"connect": {"punch": false}`, para que no lo intenten los dos a la vez con el mismo par.
  `admin.peers` muestra la conexión directa como `out`. La
  conexión a través del relay la establece un nodo en ejecución con su propia identidad y
  sus propios tokens (`node_dial`, `NodeDial`, `nodeDial`, desde 0.76); también esta la
  muestra `admin.peers` como `out`.
- **B conoce su IP pública** (desde 0.76, PLANUNG D5): Si B aún no tiene ninguna dirección
  observada, antes de responder a `node.nat.punch` pregunta a sus conexiones con
  `node.nat.observed` (plazo de 2 s). De lo contrario, a B detrás de NAT le faltaría el
  candidato a través del cual A lo alcanza.
- `node.nat.sync` es un `NOTIFY` y, como todos los `node.nat.*`, no requiere ningún
  derecho; esto vale también para `NOTIFY` (8.5). Encontrado en 4b.6: antes, B descartaba
  el `sync` en silencio porque el authorizer lo rechazaba, y nunca marcaba.
- Si un nodo escucha en `0.0.0.0`, escucha solo por IPv4 (en Go, `tcp4` en lugar de `tcp`;
  allí `tcp` escucha en ambos e informa `[::]`, y entonces faltan los candidatos IPv4); en
  `::`, solo por IPv6 (desde 0.79, `IPV6_V6ONLY`, también sin hole punching, 11.4).
- En Windows, `SO_REUSEADDR` en el socket de escucha permite que otros programas locales
  ocupen el mismo puerto. Por eso el nodo solo lo activa con `punch` activado; el
  handshake Noise protege las conexiones de todos modos.

**Modo de solo marcado** (desde 0.77, PLANUNG X1–X7): Si una implementación no puede
compartir un puerto entre escuchar y marcar (TS: `node:net`, verificado con Node 24 en
Windows: `EADDRINUSE`; `reusePort` solo existe al escuchar y no en Windows), marca desde
un puerto libre propio X sin listener, uno nuevo en cada intento:
- Antes de `node.nat.punch` (como A) o antes de responderlo (como B), establece desde X
  una conexión de sonda con un ayudante: con el relay de la conexión; si no, con un par
  que ella misma haya marcado por TCP (como máximo 3, plazo de 2 s). Allí llama a
  `node.nat.observed` y cierra la sonda; la respuesta es la dirección pública de X.
- Candidatos: primero la dirección pública de X, luego las IP públicas observadas con X
  (muchos NAT conservan el puerto), las interfaces con X y después las direcciones de
  escucha como arriba; reglas como arriba, como máximo 8.
- Marca todos los destinos a la vez desde X y repite un marcado rechazado (RST) cada
  200 ms hasta el plazo. En Windows, desde un puerto solo sale una conexión a la vez; allí
  marca uno tras otro, primero los destinos públicos.
- Roles, ganador y límites como arriba. Las conexiones del otro lado a los puertos de
  escucha propios pasan al intento mientras este dura; después A las cierra hasta el
  plazo, para que no quede colgado ningún handshake a medias.
- Esto funciona con un NAT independiente del endpoint que descarta en silencio los SYN
  ajenos (la mayoría de los routers domésticos). En loopback, simultaneous open no
  funciona (el kernel responde de inmediato con RST); allí la conexión surge a través de
  las direcciones de escucha.

**IPv6** (desde 0.79, PLANUNG J1–J8): Un router sin NAT con firewall con estado (solo
entra lo que pertenece a una conexión existente) se comporta en el hole punching como un
NAT independiente del endpoint que descarta en silencio los SYN ajenos: los SYN salientes
de ambos lados abren el camino de vuelta, simultaneous open tiene éxito y la dirección y
el puerto no cambian. El protocolo no cambia.
- Los candidatos para `::` son las direcciones de las interfaces (globales y ULA, sin
  link-local, loopback ni multicast; Rust toma la dirección de origen que el sistema elige
  para un destino global) y cada IPv6 pública observada con cada puerto IPv6 propio. En el
  registro (13.2) solo entran las públicas; ULA es `lan` (2).
- Direcciones de privacidad (RFC 8981): Las conexiones salientes toman la dirección de
  origen que el sistema elige, normalmente la temporal; los ayudantes ven esa misma, y
  desde ella marca el nodo en el hole punching (solo vincula el puerto). Si cambia, se
  aplica 13.1 «Cambio de red».
- Candidatos mixtos: Cada lado marca cada candidato del otro lado desde su dirección de la
  misma familia (o desde X); si no tiene ninguna, lo omite. Gana la primera conexión con
  handshake completo, sea cual sea la familia. En el modo de solo marcado, TS busca X en
  `::`, para que el puerto esté libre en ambas familias.
- Sin apertura automática del firewall (13.2). Si descarta todo lo entrante, se sigue con
  el relay.

Con NAT simétricos (p. ej. muchas redes móviles), el hole punching no suele tener éxito;
se sigue con el relay. Las implementaciones que no pueden hacerlo usan solo el relay y
responden a `node.nat.punch` con `404`. Con mapeo de puertos (13.2), un nodo detrás de un
router adecuado es alcanzable directamente incluso sin hole punching.

### 13.5 Balanceo de carga

Si varios nodos ofrecen el mismo método, la aplicación PUEDE llamarlo por su nombre en
lugar de hacerlo en un ID de par. El proveedor lo elige un balanceador en el
llamante; no hay un balanceador de carga central.

- **Solo si se pide** (decidido el 2026-12-21): El caso normal es la llamada directa al ID
  de par o a la conexión que indica la aplicación; el balanceo de carga nunca cambia nada
  en eso. Solo actúa si el llamante lo pide expresamente para esa llamada, y solo está
  pensado para métodos que varios proveedores resuelven de forma equivalente (calcular,
  renderizar, buscar). Los métodos que deben ir a un interlocutor determinado (p. ej.
  llamar a una persona, un mensaje a un dispositivo) se llaman siempre directamente.
- **Ambas cosas son posibles**: Si la llamada es directa o balanceada lo decide el
  llamante en cada llamada, no el método. El mismo método puede llamarse una vez
  directamente en un nodo concreto y otra vez de forma balanceada.

- **Proveedores**: de una lista configurada por servicio y de los manifiestos de los pares
  con los que el nodo ha estado conectado (caché por hash, 7). Un proveedor solo cuenta si
  su manifiesto tiene el método en el tipo exigido (kind). Como un nombre no demuestra
  nada (7.1), la aplicación PUEDE limitar la elección a la lista configurada (`only`,
  0.65).
- **En las bibliotecas** (0.65): funciones propias junto a la llamada directa, ya que esta
  recibe una conexión: `createBalancer`, `balancedCall`, `balancedNotify`,
  `balancedSource`, `balancedSink`, `balancedDuplex`, `balancerCandidates` y
  `closeBalancer` (Go `NewBalancer`, `BalancedCall` …; Rust `create_balancer`,
  `balanced_call` …). Opciones por llamada: `needs` (sustituye individualmente `must`,
  `should` e `important` de `$describe`), `mode` (`cost` predeterminado, `roundRobin`,
  `key` con `key`) e `idempotent` (sustituye el valor de `$describe`). `needs` e
  `idempotent` proceden del `$describe` del primer proveedor, en orden de ID de par, que
  los indica. Por cada conexión, el balanceador pide una vez `$describe` (cuya duración
  cuenta como RTT) y sigue `node.load.watch`, si se ofrece, con un watch por conexión para
  todos los balanceadores; con un proveedor nuevo, en la primera llamada se espera como
  máximo 1 s a su primer informe. Las llamadas abiertas propias son las llamadas abiertas
  en la conexión sin el watch. La duración hasta `DONE` solo la mide con kind 0. Ningún
  proveedor adecuado: `503` (con grupos exigidos, el mensaje los nombra). Otras opciones
  del balanceador (0.95): `must` (valor de base para cada una de sus llamadas) y
  `trustGroupsFrom` (véase Grupos y zonas más abajo). `closeBalancer` (desde 0.111, de forma
  ordenada) cierra solo las conexiones que ha marcado el propio balanceador: `$goaway` con el
  motivo 0, como máximo 2 s para las llamadas en curso, después cierre ordenado (6.6); retorna
  cuando están cerradas. Las conexiones de la aplicación o del nodo permanecen abiertas.
  Una cancelación por parte del llamante no cuenta para ningún proveedor; `502` se
  considera error de conexión, `504` timeout. `providerState` (Go `ProviderState`, Rust
  `provider_state`) indica el estado de un proveedor en el balanceador (`ok`, `paused`,
  `probe`, `avoid`), p. ej. para herramientas (0.66). La opción `onChoose` (Go `OnChoose`,
  Rust `on_choose`) se invoca con cada proveedor elegido antes del intento; si hay éxito,
  ha respondido el último nombrado (0.67).
- **Comando** (0.66): `alligator node call <methode> [arg…] --balance` reparte entre
  varios nodos: cada `--node node.json` (local), cada archivo `--target` de `node connect`
  y `--peer …`; si no se indica nada, el destino recordado. Opciones `--mode
  cost|roundRobin|key`, `--key`, `--needs json`, `--idempotent` y `--repeat n`.
  `--candidates` muestra, en lugar de hacer una llamada, la clasificación (par, nivel,
  `cost`, `f`, `open/max`, CPU libre, RAM y ancho de banda) y los proveedores omitidos con
  el motivo. Un nodo que no es alcanzable se notifica y se omite; si ninguno es
  alcanzable, el comando termina con un error. Los valores solo aparecen en la salida y no
  se almacenan en ningún sitio (14.2).
  **Grupos** (0.95): `--group a,b` añade a `must.groups` una lista interna (coma = uno de
  ellos; repetido = y), p. ej. `--group org:klinik-nord,org:klinik-sued --group
  zone:de`. Las conexiones reciben un authorizer con los roots de `--root
  <root-id|datei.id>` (repetible) y de los `roots` de cada archivo `--node`; si todos esos
  archivos fijan `trustGroupsFrom`, se aplica su unión, que se puede restringir con
  `--trust-groups-from <root-id|datei.id>` (repetible). Sin root y con grupos en las
  necesidades, el comando informa de que los grupos no se pueden comprobar; con más de un
  root y sin restricción, nombra los roots que confirman grupos. `--candidates` muestra la
  columna `groups` (`?` no comprobable, `–` ninguno); `node status`, los grupos de
  `admin.status`.
- **App** (0.67): Para un método, la app muestra a petición los candidatos de todos los
  nodos conectados, ordenados como en la llamada balanceada, con los valores libres, el
  equipamiento aproximado, `cost` y RTT, así como los nodos omitidos con el motivo.
  Conmutadores para `important` y unas necesidades propias (JSON) sustituyen las
  necesidades de `$describe` solo para esta vista y la siguiente llamada. «Llamar de forma
  balanceada» („Verteilt aufrufen“) (kind 0, por tiempo de espera o por turnos) indica el
  nodo que ha respondido; llamar directamente sigue siendo el caso normal.
  Cada candidato y cada tarjeta de nodo con `node.load.*` se colorea según la carga:
  lo ocupado es `1 − frei/Ausstattung` (CPU y GPU en %, RAM frente a `hw.ram`, ancho de
  banda frente a `hw.net.up`) y `open/max`; por debajo del 50 % verde, por debajo del 80 %
  amarillo, en otro caso rojo; decide el cuello de botella entre `important` (y siempre
  `open`). La app consulta cada 5 s y solo conserva el último valor, sin historial (14.2).
  **Zonas** (0.95): Las conexiones de la app comprueban los grupos frente a los roots que
  la propia app ha creado o desbloqueado (recuerda sus ID), no frente a `admin.roots.ls`
  del nodo conectado, porque entonces se confiaría en el nodo que se quiere comprobar.
  Cada candidato muestra sus grupos, las zonas (`zone:…`) por separado, y como motivo
  «falta un grupo» („Gruppe fehlt“) o «no comprobable» („nicht prüfbar“) (la app no conoce
  ningún root). Campos «Grupos (obligatorio)» („Gruppen (muss)“) y «Grupos (preferidos)»
  („Gruppen (bevorzugt)“) (coma = uno de ellos, punto y coma = y); al firmar un token, un
  campo «Zonas» („Zonen“) (fija `group("zone:…")`); la tarjeta del nodo muestra las zonas
  de `admin.status`.
- **Informar de la capacidad libre y del equipamiento**: Todo proveedor DEBERÍA informar
  de cuánta capacidad tiene libre, y PUEDE informar del equipamiento que tiene:

  | Método | kind | Resultado o items |
  |---|---|---|
  | `node.load.get` (ID 57) | 0 | `load` con `hw` |
  | `node.load.watch` (ID 58) | 2 | Items: `load`, en cuanto un valor cambia de forma apreciable (abajo), como máximo cada 5 s; `hw` solo en el primer item y cuando cambia |

  ```
  load = {? "cpu": 0..100,    ; CPU libre en % (sobre todos los núcleos, pasos del 10 %); omitir sin medición (0.63)
          ? "ram": uint,      ; memoria de trabajo libre en MB (redondeada hacia abajo a 64 MB); omitir sin medición (0.64)
          ? "net": uint,      ; ancho de banda saliente libre en KB/s (estimado); omitir sin hw.net (0.64)
          "open": uint,       ; llamadas en curso de la aplicación en todas las conexiones (abajo)
          "max": uint,        ; límite de llamadas abiertas por conexión (6.5, limits.inboundCalls)
          ? "gpu": 0..100,    ; GPU libre en % (pasos del 10 %), solo con GPU
          ? "vram": uint,     ; VRAM libre en MB (redondeada a 256 MB), solo con GPU
          ? "hw": hw}         ; equipamiento, véase abajo

  hw = {? "cpu":  {"cores": uint, "score": uint},   ; puntos por núcleo, 100 = referencia
        ? "ram":  uint,                              ; total en MB, redondeado a 1024 MB
        ? "gpu":  [* {"vram": uint,                  ; MB, redondeado a 1024 MB
                      "score": uint,                ; 100 = referencia
                      "api": [* tstr]}],             ; "cuda", "rocm", "metal", "vulkan", "webgpu"
        ? "net": {"up": uint, "down": uint}}         ; conexión de red en KB/s
  ```

  Los ID son un valor prefijado, como en `admin.*`; el llamante los toma del manifiesto.
  El prefijo `node.` pertenece al nodo (7.1).
  **Medición** (0.64): La CPU libre es la proporción de tiempo inactivo de todos los
  núcleos desde la última medición (la base avanza como máximo cada segundo), redondeada
  hacia abajo al 10 %; la memoria de trabajo libre es la disponible del sistema (p. ej.
  `MemAvailable` en Linux), redondeada hacia abajo a 64 MB. El proveedor estima el ancho
  de banda libre a partir de la capacidad de conexión configurada `hw.net.up` menos lo que
  ha enviado desde la última medición, sin bajar de 0, redondeado hacia abajo al 10 % de
  `hw.net.up`. Lo que un nodo no puede medir, lo omite (`cpu`, `ram`; `net` sin `hw.net`;
  la referencia no mide `gpu` ni `vram`). Los valores se redondean de forma gruesa porque
  son metadatos. `open` cuenta las llamadas entrantes en curso de la aplicación en todas las
  conexiones; no cuentan los métodos de protocolo (`$…`), los métodos del nodo (`admin.…`,
  `node.…`, entre ellos la propia consulta de carga, los `node.load.watch` abiertos y los
  holds), los NOTIFY ni las llamadas salientes propias (desde 0.105).
  **De forma apreciable** para `node.load.watch`: El primer item llega de inmediato y con
  `hw`; después el nodo comprueba cada segundo y envía si han pasado 5 s desde el último
  item y `cpu` o `gpu` han cambiado al menos 10 puntos porcentuales, `ram`, `net` o `vram`
  al menos un 10 % del último valor enviado, `open` al menos un 10 % de `max` (como mínimo
  1) o `max` en cualquier medida, o si se añade o desaparece un valor.
  Los **puntos** son clases de rendimiento y DEBEN ser potencias de dos multiplicadas por
  25 (25, 50, 100, 200, 400, …). Proceden de la configuración del nodo o de una breve
  prueba de medición al arrancar. Nunca se comunican nombres de modelo ni números de
  serie. Un nodo PUEDE omitir `hw` total o parcialmente; los datos que faltan cuentan como
  100 puntos, sin GPU. `hw` es válido mientras exista la conexión; un informe nuevo lo
  sustituye por completo. Los campos que un lector no conoce (de una versión posterior)
  los pasa por alto. A `node.load.*` solo puede llamar un par admitido que tenga en el
  proveedor el derecho para al menos un método de aplicación; el proveedor PUEDE
  restringirlo más.
  En detalle (0.64): El nodo no comprueba `node.load.*` solo mediante
  `right("node.load.get")`; la llamada está permitida si el par puede llamar al propio
  método o al menos a un método de aplicación del nodo (ID desde 8, no `admin.*`, no
  `node.*`), comprobado con argumentos vacíos; en otro caso `403`. Como máximo un
  `node.load.watch` por conexión (9.2).
  Coste: `hw` unos 40–80 bytes una vez por conexión; en reposo 0 bytes, en otro caso un
  item pequeño como máximo cada 5 s.
- **Protección de datos de los informes de carga** (0.62): La carga y el equipamiento de
  un dispositivo que pertenece a una persona (p. ej. un móvil) son datos personales a
  través del ID de par (14.1). Por eso un nodo informa `node.load.*` solo si lo ofrece
  expresamente (clave `load` en `node.json`, predeterminado `false`, 11.4); en otro caso,
  `node.load.get` y `node.load.watch` faltan en el manifiesto y responden con `404` como
  cualquier método inexistente. Los servidores y nodos de cálculo a los que se vaya a
  llamar de forma balanceada lo activan. El llamante PUEDE usar los valores únicamente para
  la selección: en memoria como máximo mientras sean válidos (30 s), no en el registro de
  auditoría, no en disco y sin transmitirlos. Las herramientas los muestran en vivo y no
  llevan historial.
- **Necesidades de un método** (opcional en `$describe`, 7.2):

  ```
  needs = {? "must":    requirement,   ; límite estricto
            ? "should":  requirement,   ; límite flexible
            ? "important": [* resource]} ; lo que decide la selección; predeterminado ["cpu"]
  requirement = {? "cpu":  {? "cores": uint, ? "score": uint, ? "free": 0..100},
                 ? "ram":  uint,                                   ; libre en MB
                 ? "gpu":  {? "vram": uint, ? "score": uint, ? "api": [* tstr], ? "free": 0..100},
                 ? "net": {? "up": uint, ? "down": uint},          ; libre en KB/s
                 ? "groups": [+ name] / [+ [+ name]]}              ; grupos acreditados (0.95)
  resource = "cpu" / "gpu" / "ram" / "net"
  ```

  Los proveedores que no cumplen `must` no se eligen nunca. Los proveedores que no cumplen
  `should` solo entran en juego si no sirve ningún otro. Con `"api"` basta una de las
  interfaces indicadas. Si un valor es desconocido (sin informe o con más de 30 s), un
  requisito sobre un equipamiento (`cores`, `score`, `vram`, `api`, `net.down`;
  `net.down` se compara con la conexión `hw.net.down`) se considera no cumplido, y uno
  sobre valores libres (`free`, `ram`, `net.up`), cumplido. Un requisito sobre la GPU
  exige una prueba de que la hay (`hw.gpu` no vacío o un `load.gpu` reciente).
  **Ampliaciones posteriores** (0.63): Las claves de un requisito que un lector no conoce
  se consideran no cumplidas bajo `must` (el proveedor no se elige; seguro si la clave es
  una regla de protección de datos) y se omiten bajo `should`; los recursos desconocidos
  en `important` se omiten, y las claves desconocidas en el nivel superior se pasan por
  alto. Un tipo erróneo en una clave conocida sigue siendo un error. Así se pueden añadir,
  p. ej., grupos como necesidad sin una nueva versión del protocolo. La aplicación PUEDE
  sobrescribir las necesidades en la llamada (p. ej.
  `call("image.render", args, {important: ["gpu"]})`).
  La forma de 0.8, `{? "cpu": 0..100, ? "ram": MB, ? "net": KB/s}`, sigue siendo válida y
  significa lo mismo que
  `{"should": {"cpu": {"free": …}, "ram": …, "net": {"up": …}}}`.

  Ejemplos según el tipo de par:

  | Tipo de par | Método de ejemplo | `needs` |
  |---|---|---|
  | Gráficos / IA | `image.render` | `{"must": {"gpu": {"vram": 8192, "api": ["cuda", "vulkan"]}}, "important": ["gpu"]}` |
  | Cálculo | `video.encode` | `{"should": {"cpu": {"cores": 8}}, "important": ["cpu"]}` |
  | Memoria / caché | `cache.find` | `{"must": {"ram": 16384}, "important": ["ram"]}` |
  | Red / archivos | `file.upload` | `{"should": {"net": {"up": 10000}}, "important": ["net"]}` |
  | Todo junto | `simulation.start` | `{"must": {"gpu": {"vram": 4096}, "ram": 32768}, "important": ["gpu", "cpu", "ram"]}` |
  | Pequeño y rápido | `status` | sin `needs` |

- **Grupos y zonas** (0.95, PLANUNG 4e.6): Una llamada balanceada PUEDE ir únicamente a
  proveedores que acrediten un grupo, p. ej. para que los datos personales solo se traten
  en `zone:ch` o `zone:eu`.
  - **Zona = grupo**: Una zona es un grupo corriente (8.3, 8.4); `zone:` delante del
    nombre es solo una recomendación para que las personas y la app reconozcan las zonas.
    Se comprueba el nombre completo, byte a byte, sin jerarquía: `zone:eu` no abarca ni
    `zone:de` ni `zone:ch`; un nodo que cuenta para varias zonas recibe cada una como
    grupo propio. Recomendado: lugar con código de país según ISO 3166-1 en minúsculas
    (`zone:ch`, `zone:de`; subdivisiones según ISO 3166-2, `zone:de-by`), jurisdicción
    (`zone:eu`, según necesidad p. ej. `zone:eu-ok` para «los datos pueden ir allí según
    el RGPD»; qué entra ahí lo decide el root al emitir), organización con `org:`
    (`org:klinik-nord`), otros roles sin prefijo (`rechenfarm`). `:` solo separa el tipo y
    el valor; a diferencia de `.` en los métodos, no forma prefijos. Sin nombres de
    personas (8.3).
  - **Forma**: `groups` bajo `must` y `should`. Una lista de nombres significa «al menos
    uno de ellos» (`["zone:ch", "zone:eu"]`); una lista de listas significa «uno de cada
    lista interna» (`[["org:klinik-nord", "org:klinik-sued"], ["zone:de"]]`). Como máximo
    8 listas internas, cada una con 1–16 nombres, en total como máximo 16, nombres como en
    8.3; los nombres duplicados en una lista interna se ignoran. Vacía, lista interna
    vacía, mezclada, anidada a mayor profundidad, demasiados, algo que no es texto o un
    nombre no válido: error `format` en `needs.must.groups` o `needs.should.groups`.
  - **Acreditación**: Los grupos de un proveedor cuentan **solo a partir de tokens** que
    este presenta como holder (HELLO o HELLO_R y `$present`, 8.7) y que superan en el
    llamante todas las comprobaciones al presentarlos: firma de un root en el que confía
    el **llamante**, revocación, en el perfil `pq` el sello, `holder` = ID de par del
    proveedor autenticado mediante Noise. Solo cuentan los facts `group` con exactamente
    un término `string` en el authority block, leídos sin evaluación desde el Protobuf,
    como `holder`; un nombre que infringe 8.3 no cuenta. Un token acredita sus grupos solo
    si sus checks se cumplen ahora: el llamante lo evalúa con los facts `peer(Anbieter)`,
    `node(eigene ID)`, `time(jetzt)`, sin `method`, `kind`, `arg` y sin `access.datalog`,
    con la policy `allow if peer($p), holder($p);` y los límites de 9.2. Un token caducado
    o restringido a métodos no acredita, por tanto, nada. El resultado por proveedor es la
    unión de sus tokens, ordenada. Nunca cuentan las indicaciones del proveedor
    (`$describe`, `hw`, `load`, `node.json`, registro), los derechos de grupo locales ni
    los tokens que posee el propio llamante.
  - **Caché**: El llamante PUEDE conservar los grupos por par hasta 60 s; un token nuevo
    del par vacía su entrada, una revocación nueva las vacía todas, y con la última
    conexión del par la entrada desaparece. Una evaluación que alcanza un límite de
    ejecución no acredita nada y no se almacena.
  - **Qué roots**: Por defecto son todos los roots en los que confía el authorizer del
    llamante (8.1). `trustGroupsFrom` en `node.json` (11.4) y como opción del balanceador
    (Go `TrustGroupsFrom`, Rust `trust_groups_from`) los restringe; la opción solo puede
    restringir más la lista de `node.json` (intersección). Vacío significa: ningún root
    confirma grupos. Si el llamante confía en varios roots sin restricción, las
    herramientas lo advierten, porque cada uno de ellos puede asignar grupos; los roots
    con ámbito (8.12) no cuentan a estos efectos. De un root con ámbito solo cuentan los
    grupos de su ámbito.
  - **Las conexiones necesitan un authorizer**: Solo una conexión con `access` obtiene y
    comprueba los tokens del lado remoto; un cliente sin nodo pasa a `connect`/`dial` un
    `access` con los roots deseados. El balanceador lo toma de la conexión y, en una
    conexión nueva, espera hasta que los tokens del HELLO del lado remoto se hayan cargado
    o hayan fallado (`helloTokens`, Go `HelloTokens`, Rust `hello_tokens_loaded`; como
    máximo 1 s, igual que con el primer informe de carga). Sin acreditación (sin token,
    sin `access`, no válido), `groups` no se cumple, tanto bajo `must` como bajo `should`;
    a diferencia de los valores libres, aquí nunca se aplica «desconocido = cumplido».
    `Candidate` tiene `groups` (ausente = no comprobable).
  - **Valor de base de la aplicación**: La opción `must` del balanceador (Go `Must`, Rust
    `must`) se aplica a cada una de sus llamadas además de las necesidades; en `groups`,
    las listas internas de ambos se aplican conjuntamente. Ni `needs` por llamada ni
    `$describe` las sustituyen. Como `needs` de `$describe` procede del propio proveedor,
    los `groups` de allí solo cuentan como complemento: **Una regla de protección de datos
    DEBE fijarla el llamante**, como valor de base o en `needs` de la llamada, p. ej.
    `createBalancer({ conns, must: { groups: ["zone:ch", "zone:eu"] } })`.
  - **Sin repliegue**: Si ningún proveedor cumple `must.groups`, la llamada termina con
    `503`, también después de pausas, `429` o reintentos. Quien quiera un repliegue pone
    el grupo bajo `should`: `{"must": {"groups": ["zone:eu-ok"]}, "should": {"groups":
    ["zone:ch"]}}` significa «solo donde el RGPD lo permita, preferiblemente en Suiza».
  - **Versiones anteriores**: Los llamantes anteriores a 0.95, con `groups` bajo `must`,
    no eligen ningún proveedor (clave desconocida); bajo `should` lo ignoran. Un proveedor
    solo necesita un token en `held/`; con más de 8 tokens propios, debe estar entre los 8
    primeros (9.2).

- **Selección (predeterminada)**:
  1. **Filtrar** según `must` (con el valor de base del balanceador) y según el estado
     (pausado o evitado tras `429`, véase Fallos). Si no queda ningún proveedor, la
     llamada termina localmente con `503`. En la clasificación, los proveedores omitidos
     reciben el motivo `groups` si no cumplen `must.groups` (comprobado antes que `must`),
     en otro caso `must`. Los demás se reparten en **niveles**: 0 cumple `should`, 1 no
     cumple `should`, 2 está en su límite (`open ≥ max` según su informe). Solo se elige
     del mejor nivel ocupado.
  2. **Puntuar** con el **tiempo de espera previsto**:

     ```
     cost = RTT + d × (open + 1)                            ; cuanto menor, mejor
     d    = 50 ms / min(8; max(0,05; f))                    ; duración estimada de una llamada
     f    = min sobre r en "important" de power(r)          ; decide el cuello de botella
     power("cpu") = cpu/100 × cpu.score/100
     power("gpu") = gpu/100 × gpu.score/100                 ; mejor GPU adecuada, sin ella: 0
     power("ram") = min(1; ram / needs.ram)                 ; sin necesidades: ram / 8192
     power("net") = min(1; net / needs.net.up)              ; sin necesidades: net / 10240
     ```

     Sin `"important"` se aplica `["cpu"]`; con 100 puntos, esta es la fórmula de 0.8.
     Si `load` es desconocido, se aplica `power("ram") = power("net") = 0,5`. La necesidad
     de RAM o de `net.up` es la mayor de `must` y `should`.
     El llamante cuenta también `open` él mismo (sus propias llamadas abiertas en el
     proveedor) y toma el valor mayor entre su propio recuento y el informe, porque los
     valores comunicados siempre están algo desfasados. Los informes con más de 30 s se
     consideran desconocidos (entonces `cpu = 50`, `gpu = 50`, 100 puntos). Para flujos
     con muchos datos (kind 1–3), el llamante prefiere además el proveedor con el que
     midió por última vez el mayor rendimiento de transferencia.
  3. **Medir en lugar de creer**: El llamante DEBERÍA llevar, por cada (proveedor,
     método), la duración real hasta `DONE` como media móvil (el primer valor es el
     inicial, después `neu = alt + 0,2 × (Messung − alt)`). A partir de 5 mediciones,
     sustituye a `d`. Así, un proveedor que comunica demasiada capacidad queda bien
     clasificado al cabo de pocas llamadas; el tope de 8 para `f` limita la ventaja hasta
     entonces.
  4. **Extraer dos al azar**, ponderados por `max(0,05; f)`, y tomar el que tenga el menor
     `cost`. El azar impide que todos los llamantes arrollen a la vez al mismo «mejor»
     proveedor. En detalle (para que las implementaciones puedan comprobarse con
     vectores): ordenar los proveedores del mejor nivel por los bytes del ID de par; el
     primer número aleatorio u₁ ∈ [0, 1) extrae el primero, u₂ extrae el segundo entre los
     restantes (el proveedor en el que la suma acumulada de los pesos supera u × peso
     total); con igual `cost` gana el primero. Si solo hay uno, se toma ese.

  La fórmula es una recomendación; la elección tiene lugar solo en el llamante y no tiene
  por qué ser igual en todas las implementaciones. Las bibliotecas en TS, Go y Rust
  calculan igual y se comprueban con `vectors/balance.json` (selección, lectura, fallos,
  reintentos, media).
- **Otros procedimientos** (seleccionables): **por turnos** sobre el mejor nivel, ordenado
  por ID de par, ponderado según la configuración, y **fijo por clave** (rendezvous
  hashing sobre un valor que indica la aplicación: se elige el proveedor con el mayor
  BLAKE2s-256(clave como UTF-8 ‖ ID de par); la misma clave acaba en el mismo proveedor, y
  si uno desaparece, solo cambian sus claves).
- **Fallos**: Tras 3 errores seguidos (error de conexión, `500`, `502`, `503`, timeout),
  un proveedor se pausa 30 s y después se prueba con una sola llamada; si esta falla,
  otros 30 s; si tiene éxito, el proveedor vuelve a contar con normalidad. Durante la
  llamada de prueba sigue considerándose pausado. Tras `429` se le evita durante 5 s.
  `421` (6.4) no dice nada sobre el proveedor, solo sobre la conexión: no cuenta ni como error
  ni como éxito (desde 0.111). Si la llamada de prueba termina sin decir nada sobre el
  proveedor (`421`, cancelación por parte del llamante, `notify` sin respuesta), la siguiente
  llamada es la llamada de prueba.
  Cualquier otro desenlace pone a cero el recuento de errores.
- **Reintentar con otro proveedor**: si es seguro que la llamada no se ha ejecutado (sin
  conexión, `421`, `429`, `404`); en otro caso, solo con `"idempotent": true`. Como máximo 2
  reintentos dentro del plazo de la llamada. Un flujo solo se reintenta mientras no haya
  llegado ningún `ITEM`. En detalle (0.65): `source` espera el primer item o el final,
  para que un rechazo inmediato pueda ejecutarse en otro sitio; `sink` retiene el primer
  item hasta que se ha enviado, y solo reintenta antes de eso; `duplex`, solo si falla la
  apertura.
- El llamante necesita un token que sea válido en todos los proveedores.
- **Se aplica a todos los tipos de llamadas** (kind 0–4):
  - **Métodos sin flujo** (kind 0): Cada llamada se vuelve a balancear.
  - **Flujos** (kind 1–3): El proveedor se elige en el `CALL`, y toda la llamada se queda
    con él, porque un flujo en curso tiene estado en el proveedor. Los flujos abiertos
    cuentan en la selección como llamadas abiertas; así, los flujos nuevos van a parar a
    los proveedores menos cargados. Si un flujo se interrumpe, solo se reintenta si aún no
    ha fluido ningún `ITEM` (de lo contrario, el proveedor no sabría dónde continuar) y
    las reglas anteriores lo permiten. Continuar en otro sitio es cosa de la aplicación,
    p. ej. con una posición como argumento.
  - **`notify`** (kind 4): se envía a un proveedor elegido; como no hay respuesta, no se
    reintenta nada.

## 14. Protección de datos

Lo que es «conforme» con el RGPD o con la LPD suiza (DSG) no es un protocolo, sino la
**operación** de una red: quien la opera es el responsable del tratamiento y regula la finalidad,
la base jurídica y la información a los interesados. Alligator v2 está construido de modo que
ayude a ello: protección de datos desde el diseño y por defecto (art. 25 del RGPD, art. 7 de la
LPD), seguridad del tratamiento (art. 32 del RGPD, art. 8 de la LPD), y herramientas para el
acceso, la supresión y las notificaciones. Esta sección es una valoración técnica, no un
asesoramiento jurídico.

### 14.1 Datos personales en el protocolo

| Datos | Relación con una persona | Dónde |
|---|---|---|
| ID de par | seudónimo; dato personal en cuanto un dispositivo se asigna a una persona | handshake, tokens, logs, registros |
| Direcciones IP | datos personales | conexiones, registros de direcciones, logs, `node.nat.observed`, `admin.peers` |
| Tokens | ID de par con grupos y derechos | caché de tokens, `$token` |
| Registro de auditoría | quién llamó qué método y cuándo | cada nodo (9.3) |
| Revocaciones | atribuibles indirectamente a un holder | todos los nodos (8.8) |
| Registros de direcciones | ID de par, direcciones IP, momentos | caché, `$lookup`, pkarr |
| Relay | quién está conectado con quién y cuándo | relay (13.3) |
| Informes de carga | carga y equipamiento de un dispositivo (clases aproximadas, sin nombres de modelo) | `node.load.*` (13.5) |
| Ejecuciones de workflows | llamante y momento | host de flujos (12) |
| Contenidos de las llamadas | arbitrarios, asunto de la aplicación | siempre cifrados en tránsito |

### 14.2 Valores predeterminados

Un nodo DEBE arrancar con estos valores; las desviaciones DEBEN configurarse
expresamente:

- modo cerrado (8.10), nivel de metadatos 1 (5.3), perfil `pq`;
- **pkarr desactivado**: pkarr publica en una DHT mundial (2);
- **mDNS desactivado** (desde 0.100): ni responder ni preguntar hasta que `mdns` lo active
  (11.4); en la LAN una pregunta revela a quién se busca, una respuesta que el nodo está ahí;
- **relays únicamente de una lista configurada** (13.3), ningún relay encontrado
  automáticamente;
- informes de carga desactivados; activados, solo hacia pares autorizados (13.5);
- los grupos de los proveedores (13.5) solo en vivo: sin log, sin disco, sin reenviarlos, como
  los informes de carga. Un nombre de grupo describe un rol o un lugar, no una persona,
  pero unido a un ID de par es un metadato. Un nodo responde a `$token` antes de la
  admisión (7.1); quien conozca el `appKey` puede leer sus tokens y, por tanto, también la zona.
  Los tokens de zona propios y acotados (8.4) solo revelan la zona. Un gateway que reenvía
  debe respetar él mismo una zona; un root le da el token de zona solo en ese caso;
- logs seudónimos (14.3);
- la API de administración (11.1) solo para tokens que nombren sus métodos; `admin.peers`
  muestra ID de par y direcciones IP, sin seudonimizar.

### 14.3 Plazos de conservación y logs seudónimos

| Almacenado | Plazo |
|---|---|
| Registro de auditoría | 30 días; las direcciones IP en él se truncan a los 7 días (IPv4 a /24, IPv6 a /48) |
| Ejecuciones de workflows | 30 días |
| Caché de tokens | hasta que expire el token |
| Registros de direcciones | hasta que expiren (2) |
| Caché de claves ML-KEM estáticas | 90 días después de la última conexión |
| Revocaciones | hasta el campo `until` de la entrada (8.8) |
| Relay | sin registros de conexiones, solo contadores sin ID de par |
| Informes de carga | no se almacenan |
| Manifiestos | sin plazo (no son datos personales) |

- **Logs seudónimos**: los ID de par no aparecen en el log en claro, sino como
  `BLAKE2s-128(key = log-key, peer-id)`: BLAKE2s con parámetro de clave (RFC 7693),
  16 bytes de salida, sobre el ID de par binario (`vectors/audit.json`). El `log-key` es un
  valor aleatorio (32 bytes) que solo está en el nodo y cambia cada 30 días; una
  clave antigua se borra cuando su sucesora tiene más de 30 días (para entonces los
  logs de su periodo ya no están). Quien busque un ID de par determinado (solicitud de
  acceso, investigación) calcula su hash con las claves existentes.
- **Direcciones IP** en el log: IPv4 con puntos, IPv6 según la RFC 5952 (en minúsculas, sin
  ceros a la izquierda, la secuencia más larga de al menos dos grupos de ceros como `::`),
  IPv4 en IPv6 (`::ffff:a.b.c.d`) como IPv4, sin zona. Truncadas: `a.b.c.0/24`, o los tres
  primeros grupos con `::/48` (p. ej. `2001:db8:1::/48`).
- Los plazos cuentan desde el momento de la entrada: se trunca cuando tiene más de 7 días,
  se borra cuando tiene más de 30 días. Un archivo diario (11.4) se borra cuando
  todo su día tiene más de 30 días.
- Una implementación DEBE hacer cumplir ella misma los plazos (borrado al arrancar y al
  menos a diario, aunque no se escriba nada nuevo; las bibliotecas comprueban cada hora
  si la última limpieza fue hace 24 h). Un operador PUEDE acortarlos; las
  prolongaciones DEBEN configurarse expresamente.

### 14.4 Acceso y supresión

La API de administración (11.1) tiene dos métodos para ello:

| Método | kind | Argumentos | Resultado |
|---|---|---|---|
| `admin.privacy.export` | 0 | `[peer-id]` | `privacy-export` (Anexo C): todo lo que el nodo almacena sobre ese ID de par |
| `admin.privacy.delete` | 0 | `[peer-id]` | `privacy-delete` (Anexo C): lo que se ha borrado y lo que permanece hasta el final del plazo |

- **Alcance**: tokens con el ID de par como `holder` (en orden ascendente por token-ref),
  entradas en el registro de auditoría, conexiones abiertas (`peer-info`) y la clave ML-KEM
  estática, en la medida en que el nodo los tenga; desde 0.84, los canjes de invitaciones
  (`invites/`, 2: `id`, nota, hora, expiración, número de comparación); además, en cuanto
  existan, registros de direcciones, ejecuciones de workflows y reservas en el relay. Todo
  nuevo almacén con datos personales DEBE incluirse en ambos métodos.
- **Log**: el nodo busca las entradas mediante el seudónimo con **cada** log-key
  existente (14.3), es decir, también en el periodo anterior. El acceso muestra las entradas
  tal como están almacenadas, con el seudónimo.
- **Supresión**: los tokens (almacén y authorizer) y la clave estática se eliminan
  de inmediato. Los canjes de invitaciones (desde 0.84) el nodo primero los revoca como
  `admin.invites.revoke` y después los elimina de los registros de datos; las revocaciones se
  cuentan una vez en `retained.revocations`. Hasta el final de su plazo (14.3) permanecen todas
  las entradas del registro de auditoría (cada tipo sirve a la seguridad, 9.3) y las
  revocaciones; el resultado indica su número, `log-bis` (la entrada más reciente más 30 días,
  en ms) y las revocaciones de bloques de los tokens borrados. Las conexiones abiertas siguen
  abiertas, pero sin tokens.
- **Suprimir no es revocar**: quien aún tenga un token lo vuelve a presentar en la siguiente
  conexión, y el nodo lo almacena de nuevo. El acceso lo termina una revocación (8.8); el
  acceso y la supresión solo afectan a datos almacenados.
- El resultado del acceso es en sí mismo datos personales: solo se entrega a través de la API
  de administración.
- `alligator privacy export <peer-id>` o `delete` lo ejecuta en todos los nodos
  de una red y resume los resultados.
- Los tokens NO DEBERÍAN contener nombres reales, direcciones de correo electrónico ni otros
  identificadores directos de personas (8.3). Los nombres pertenecen al directorio del admin,
  no a la red.

### 14.5 Registro de actividades, notificaciones, extranjero

- **Registro de actividades de tratamiento**: `alligator privacy report` genera a partir de la
  configuración de los nodos un resumen: qué datos, en qué nodos, durante cuánto tiempo,
  a quién (relays, pkarr). Sirve de base para el registro según el art. 30 del
  RGPD o el art. 12 de la LPD.
- **Violaciones de la seguridad de los datos**: la gestión de un incidente (9.4) incluye
  comprobar si hay datos personales afectados. La notificación a la autoridad de control debe
  hacerse según el RGPD en un plazo de 72 h (art. 33), según la LPD lo antes posible (art. 24).
  Para ello, el admin lista a partir de los logs los pares y periodos afectados.
- **Extranjero**: los relays y los relays pkarr pueden estar en el extranjero; la DHT de pkarr
  es mundial. Por eso un operador elige los relays conscientemente (14.2) y lo documenta en el
  registro de actividades.

---

## Anexo A: Plan de implementación

### A.1 Decisiones abiertas (propuestas)

| Punto | Propuesta |
|---|---|
| Transporte | **decidido (0.87):** TCP y transporte local, además de WebSocket (3.1; TLS solo donde sea necesario); QUIC más adelante |
| Protección de datos | **decidido (0.9):** valores predeterminados, plazos, logs seudónimos, acceso y supresión (sección 14) |
| Relay, NAT traversal, balanceo de carga | **decidido (0.8):** componentes propios de Alligator v2 (sección 13) |
| Balanceo de carga según el equipamiento | **decidido (0.10):** CPU, GPU, memoria y red con `must`/`should`/`important` y duración medida (13.5) |
| Fallback XX | más adelante |
| Perfil `pq` | **decidido (0.4):** perfil predeterminado, implementado como fase 1b justo después de `classic` (sección 4.1) |
| Lenguajes | **decidido (0.4):** JS, Go y Rust desde el principio, los tres en cada fase; matriz de interoperabilidad 3 × 3 |
| Variante JS | **decidido (0.9):** TypeScript sin paso de compilación durante el desarrollo (Node ≥ 24.12 ejecuta `.ts` directamente, las pruebas y los ejemplos se ejecutan desde `src/`); el paquete npm entrega JavaScript con `.d.ts`, porque Node.js no elimina los tipos bajo `node_modules` (desde 0.103: `npm run build` con `tsc` hacia `dist/`, por sí mismo al empaquetar); para navegadores los tipos se eliminan al publicar, sin bundler (desde 0.93: `npm run build:browser` con `stripTypeScriptTypes` de `node:module`; solo los archivos alcanzados de los paquetes `@noble`, que un import map resuelve) |
| Autenticación PQ, roots híbridos | **decidido (0.5):** ahora en lugar de en v3 (4.1, 8.11) |
| Nivel de metadatos | **decidido (0.5):** nivel 1 por defecto (5.3) |
| Administración | **decidido (0.6, 0.53):** `alligator` como línea de comandos en Rust (antes TypeScript); interfaz como aplicación de escritorio con Tauri y React que usa directamente la biblioteca de Rust; API de administración (11) |
| Workflows | **abierto:** si un sistema de flujos tiene sentido; borrador en la sección 12 |

### A.2 Fases

1. **Noise IK + HELLO + frames + manifiesto** sobre TCP, en JS, Go y Rust, con llamadas
   kind 0, `$manifest`, `$describe`, errores de conexión (5.1) y límites (6.5).
   Prueba de interoperabilidad: cada lenguaje como cliente contra cada uno como servidor
   (9 combinaciones).
   Detalles: `PLANUNG.md`, sección 3.
   El nivel de metadatos 1 con `PAD` (5.3) forma parte de ello.
   Después la **fase 1b, perfil `pq`** (sección 4.1) con autenticación PQ, caché y
   obtención de las claves estáticas, con vectores.
2. **Streams y créditos** (kind 1–3), `notify`, cancelación con 499 incluida la
   confirmación (6.2).
   Después la **fase 2b**: nivel de metadatos 2 (ritmo, tráfico de cobertura, frames que
   cruzan los límites de mensaje).
3. **Biscuit**: authorizer, `$token`, `$present`, caché de tokens, grupos, acceso local,
   revocación con `$revocations`, modo cerrado (8.10), límites (9.2), registro de
   auditoría (9.3), roots híbridos con sello PQ y revocaciones con dos firmas (8.11);
   revocaciones con `until`, plazos de conservación y logs seudónimos (14.3).
   Además, los primeros comandos de `alligator`: crear un root, emitir, restringir y
   revocar tokens (11.2, 11.3).
   Después la **fase 3b**: API de administración (11.1) con transporte local en las tres
   implementaciones, esquemas en `$describe` (7.2), comandos `alligator node …`;
   acceso y supresión (14.4), `alligator privacy …` (14.5).
   **Fase 3c (abierta, solo si se deciden los workflows)**: motor de flujos en JS (12),
   `admin.flows.*`, despliegue desde la línea de comandos.
4. **Direcciones**: forma de texto del ID de par, Multiaddr, registros de direcciones (con
   `static-ek`), tickets, `$lookup`, mDNS con ID oculto, entradas pkarr cifradas;
   gestor de conexiones (13.1) y balanceo de carga (13.5).
   Antes, el **comando común `alligator`** (✅ 0.52, en Rust ✅ 0.53):
   `alligator run [node.json]` arranca un nodo en Rust, Node.js o Go (`--engine`),
   `alligator root|token|ticket|node …` lo administra;
   los comandos sin conexión con la clave root y los comandos a nodos en ejecución siguen
   siendo subcomandos separados. Después, la **vitalidad en tres niveles** (✅ 0.70)
   (4: keepalive según el transporte, plazos por llamada con `ERROR 504`, `$ping` solo con
   llamadas abiertas), y solo entonces el gestor de conexiones y el balanceo de carga
   (✅ 0.63–0.67).
   Después la **fase 4b, NAT** (PLANUNG 67; 4b.1 ✅ 0.71, 4b.2 ✅ 0.72, 4b.3 ✅ 0.73, 4b.4 ✅ 0.74, 4b.5 ✅ 0.75, 4b.6 ✅ 0.76 con
   mapeo de puertos y entorno de pruebas en Docker, 4b.6b ✅ 0.77 hole punching en TS, 4b.6d ✅ 0.78 hole punching y ayuda NAT activables por separado, 4b.6c ✅ 0.79 IPv6 detrás del firewall de un router, sin apertura automática, 4b.7 ✅ 0.80 medición, fase 4b aceptada): mapeo de puertos, `node.nat.observed`, `node.nat.dialback`, relay,
   hole punching (13.2–13.4). Probado con network namespaces de Linux y NAT
   (independiente del punto final y simétrico).
   Después la **fase 4c, invitaciones** (PLANUNG 68; 4c.1 ✅ 0.81 formato, 4c.2 ✅ 0.82 ámbito de los roots, 4c.3 ✅ 0.83 invitaciones en quien invita, 4c.4 ✅ 0.84 canje, 4c.5 ✅ 0.85 confirmación y contrainvitación, 4c.6 ✅ 0.86 renovación, 4c.6b ✅ 0.94 dispositivos propios): QR de invitación con ticket sin `static-ek` y
   código de un solo uso, canje a través de la conexión (`$invite`), token del
   root que invita solo con los derechos de la invitación (PLANUNG 10.7).
   Después la **fase 4d, DHT propia** solo para la red propia (claves ocultas,
   registros cifrados, UDP sin handshake, desactivada por defecto; PLANUNG 20.3).
   Independientemente de ello, la **fase 4f, gestor de conexiones** (13.1, PLANUNG «Fase 4f»;
   4f.1 ✅ `$goaway` y `421`, 4f.2 ✅ pool en el nodo, 4f.3 ✅ 0.100 encontrar direcciones,
   4f.4 ✅ 0.101 tiempo de espera y límites, 4f.5 ✅ 0.102 pares permanentes, 4f.6 ✅ 0.108
   directo en lugar de relay, 4f.7 ✅ 0.109 cambio de red, 4f.8 aceptación en Docker, 4f.9 ✅
   0.111 incorporación a esta especificación).
5. **Interfaz `alligator ui`** como aplicación de escritorio con **Tauri** (Rust) y **React**:
   red, pares y tokens, grupos, nodos, llamada de métodos, arranque de nodos. La aplicación
   integra directamente la biblioteca de Rust (archivo root, tokens, revocaciones, tickets,
   cliente de administración, `run_node`); la vista web solo llama a comandos de Tauri y
   nunca tiene claves. Se conecta como cualquier nodo por TCP (más adelante QUIC), así que no
   necesita WebSocket. La aplicación se ejecuta en el equipo del admin y administra nodos en
   servidores a través de la API de administración (11.1), como `alligator node … --peer`; en
   los servidores solo se ejecuta `alligator run`, sin interfaz. Se distribuye como instalador
   del bundler de Tauri (Windows MSI/NSIS, macOS `.app`/`.dmg`, Linux `.deb`/`.rpm`/AppImage)
   con icono de aplicación, entrada en el menú Inicio o en Aplicaciones, icono en el escritorio
   si se desea, icono en el área de notificación (estado, arrancar/detener nodos) y
   actualizaciones firmadas.
   Editor de grafos (React Flow) solo si se deciden los workflows.
   Además, el **transporte WebSocket** para aplicaciones puramente de navegador sin Tauri y
   redes que solo dejan pasar HTTP(S), también como camuflaje sobre TLS en el puerto 443
   (fijado en 0.87: 2 y 3.1; pasos WS.1–WS.9 en PLANUNG, sección «Transporte WebSocket»
   (WebSocket-Transport)). Más adelante, junto con QUIC (fase 7), **WebTransport** (HTTP/3)
   como segundo transporte de navegador; WebSocket se mantiene donde falte WebTransport o UDP
   esté bloqueado.
6. **Medición** del tráfico propio (A.4), además de pruebas de carga entre lenguajes
   (presupuesto de bytes con items grandes, muchas conexiones).
7. Más adelante: fallback XX, QUIC, WebTransport para navegadores.

### A.3 Bibliotecas

Verificado:

- JS `@noble/curves` 2.x: `ed25519.utils.toMontgomery(pub)` y
  `ed25519.utils.toMontgomerySecret(seed)` devuelven claves X25519 que se corresponden
  entre sí.
- JS `@noble/hashes` (`blake2s`, `hmac`) y `@noble/ciphers` (`chacha20poly1305`)
  bastan para una implementación propia de Noise.

En uso (con «más adelante» y para workflows: solo previsto):

| Finalidad | Go | Rust | JS |
|---|---|---|---|
| Noise | `github.com/flynn/noise` **v1.1.0** (IK, BLAKE2s; sin HFS; la rama principal marca `DH25519` como obsoleto) | `snow` (claves Split mediante `dangerously_get_raw_split()`) | implementación propia con noble |
| CBOR | **códec propio según 5.4** (contraprueba en el test con `github.com/fxamacker/cbor/v2`) | códec propio según 5.4 | códec propio según 5.4 |
| Ed25519 → X25519 | `filippo.io/edwards25519` **≥ v1.1.1** (`BytesMontgomery`; versiones anteriores: CVE-2026-26958) | `ed25519-dalek` 3.x (`to_montgomery`) | `@noble/curves` |
| BLAKE2s | `golang.org/x/crypto/blake2s` | `blake2` | `@noble/hashes` |
| Multiaddr | **subconjunto propio según 2** (sin biblioteca, decidido el 2026-12-21) | subconjunto propio según 2 | subconjunto propio según 2 |
| mDNS | **implementación propia según 2** (sin biblioteca, decidido el 2026-12-21) | implementación propia; `socket2` para `SO_REUSEADDR` (ya en el lockfile a través de `tokio`) | implementación propia (`node:dgram`) |
| pkarr (opcional) | **implementación propia según 2** (sin biblioteca, decidido el 2026-12-21; solo cliente de relay, sin DHT propia), `net/http` | implementación propia con cliente HTTP/1.1 propio (solo `http://`, hasta TLS en la fase 5); `chacha20poly1305` (ya en el lockfile a través de `snow`) | implementación propia, `fetch`; además, un relay en memoria (`servePkarrRelay`) para tests y redes propias |
| Async | – | `tokio` | – |
| Biscuit | `github.com/eclipse-biscuit/biscuit-go/v2` v2.2.3 (solo Datalog v3.0) | `biscuit-auth` 7.0.0 | `@biscuit-auth/biscuit-wasm` 0.7.0 (WASM) |
| ML-KEM (pq) | `crypto/mlkem` (biblioteca estándar desde Go 1.24; `mlkemtest` para vectores desde 1.26; `NewDecapsulationKey768(seed)` para la derivación a partir de `d ‖ z`) | `ml-kem` | `@noble/post-quantum` (`ml_kem768.keygen(seed)`) |
| ML-DSA-65 (roots) | `crypto/mldsa` (biblioteca estándar) | `ml-dsa` 0.1.3 (RustCrypto, sin features estándar, con `alloc`; `ExpandedSigningKey::from_seed(ξ)`, `sign_deterministic`, `verify_with_context`) | `@noble/post-quantum` (`ml_dsa65`; contexto y firma determinista verificados) |
| CEL (workflows) | `github.com/google/cel-go` | `cel-interpreter` | `cel-js` o similar (por elegir) |
| Argon2id, XChaCha20 (archivo root) | `golang.org/x/crypto` | `argon2`, `chacha20poly1305` | `@noble/hashes`, `@noble/ciphers` |
| Mapeo de puertos (UPnP, NAT-PMP) | `github.com/huin/goupnp` (desde 0.76), `github.com/jackpal/go-nat-pmp` (más adelante) | `igd-next` (desde 0.76) | `@achingbrain/nat-port-mapper` (desde 0.76) |
| Sockets para hole punching | `net.ListenConfig`/`net.Dialer` con `Control` | `socket2` | `node:net` |
| WebSocket (3.1, desde 0.87) | **subconjunto propio** sobre `net/http` (`Hijack`), `crypto/sha1`, `encoding/base64` | **subconjunto propio** sobre `tokio`; `sha1` 0.11 (RustCrypto, familia de `sha2`), Base64 propio | **subconjunto propio** sobre `node:http`/`node:net`, `node:crypto`; en el navegador, el `WebSocket` integrado |
| TLS para `/tls/ws` (3.1, desde 0.87) | `crypto/tls`, almacén de certificados del sistema mediante `crypto/x509` | `rustls` 0.23 (sin features estándar, `ring`, `std`, `tls12`) con `tokio-rustls` 0.26, `rustls-platform-verifier` 0.7, `rustls-pki-types` 1 (desde 0.91, PLANUNG WS.7); `ring` llega a través de `rustls`. `rustls` marca el proveedor `ring` como obsoleto desde 0.23.48 porque en TLS no tiene intercambio de claves poscuántico; el handshake Noise que va dentro lo tiene en el perfil `pq` | `node:tls`; en el navegador, el navegador |
| Archivo root, código QR, frase de contraseña (comando `alligator`) | – | `argon2`, `chacha20poly1305`; código QR con implementación propia (`qr.rs`); entrada oculta mediante la consola del sistema, sin más crates | – |
| Interfaz de escritorio (`alligator ui`, fase 5) | – | Tauri 2 (2.13, feature `tray-icon` para el icono en el área de notificación; `@tauri-apps/api`, `@tauri-apps/cli`; `tauri-plugin-dialog` 2.9 para la selección de carpetas y archivos, llamado solo desde la parte Rust); instalador con NSIS 3.13 mediante el bundler de Tauri (descarga NSIS en la primera compilación); actualizaciones, arranque automático y job object con implementación propia sin más crates | React con componentes funcionales y hooks, Vite como paso de compilación solo para la interfaz |
| Controles de la interfaz | – | – | Fluent UI v9 (`@fluentui/react-components`, `@fluentui/react-icons`) |
| Editor (Datalog, `node.json`, argumentos) | – | – | Monaco (`monaco-editor` 0.58.0), cargado solo al abrirlo, solo editor y JSON; local en el instalador, sin red. `dompurify` fijado a 3.5.2 mediante `overrides` (la 3.4.17 incluida tiene GHSA-qm7q-q8h9-jg8q) |
| Editor de grafos (interfaz) | – | – | React Flow (`@xyflow/react`), solo si se deciden los workflows |

### A.4 Método de medición

- Un **proxy TCP contador** (p. ej. en Node) entre cliente y servidor cuenta los
  bytes por sentido. Funciona igual para todas las implementaciones.
- Escenarios:
  1. establecimiento de la conexión hasta «lista», en frío (manifiesto y tokens fuera de la
     caché) y en caliente (en la caché),
  2. 100 llamadas `echo("hi")` secuenciales → bytes por llamada,
  3. 100 llamadas simultáneas → efecto de la agrupación,
  4. 60 s de inactividad.
- Una API de prueba con unos 15 métodos (con `desc`, `usage`, etc.), para que el manifiesto y
  `$describe` tengan un tamaño realista.
- Solo se mide el propio Alligator v2.
- Cuánto se agrupa depende del entorno de ejecución (JS vacía la cola tras la
  iteración del bucle de eventos; Go y Rust, antes de cifrar). Por eso el escenario 3
  se indica por lenguaje. Medido en la fase 1: handshake de 222 bytes (nivel 1: 498),
  `echo("hi")` en caliente 26/24 bytes (nivel 1: 82/82), igual en las 9 combinaciones.
  Medido en la fase 1b (perfil `pq`): primer contacto con obtención de la clave 9632 bytes
  (nivel 1: 10180), después 4720 bytes (nivel 1: 4994), primer contacto con `ek-r` conocido
  5906 bytes; `echo("hi")` como en `classic`.
  Medido en la fase 2: 100 items `"hi"` en un stream Source cuestan de servidor → cliente
  **6 mensajes Noise, 709 bytes** (diferencia respecto a 0 items, servidor TS y Rust; el
  servidor Go, según los tiempos, 6–11 mensajes, hasta 799 bytes). Esta es la base para la
  fase 6; la prueba de interoperabilidad permite como máximo 20 mensajes.
  Medido en la fase 3 (spike): un token según 8.3 (ID de par de 34 bytes, un derecho, un
  prefijo, un grupo, expiración) tiene 319–321 bytes; con una restricción, 481–485 bytes
  (según la biblioteca). De ello, en el handshake solo va la referencia de 16 bytes (8.7).
  Medido en el paso 3.1 (`alligator`, TS): forma de texto (11.2) en el perfil `classic`
  521 caracteres, en el perfil `pq` 8 948 caracteres (sin clave root 5 820); revocación
  (8.8) 183 bytes y 3 540 bytes respectivamente.

### A.5 Pendiente de verificar

Aclarado según la especificación y las fuentes (2026-12-20), aún por probar en el spike de la
fase 3:
- Los literales de bytes `hex:…` se escriben en minúsculas; las políticas confían por defecto
  solo en el bloque authority y en el authorizer; `or` en checks existe en v3.0, `!=` solo desde
  v3.1.
- `biscuit-go` solo sabe Datalog v3.0, `biscuit-wasm` 0.7.0 hasta v3.3.

Verificado en el código (fase 1, 2026-12-20):
- Noise: la implementación propia en JS supera el vector de cacophony y genera los mismos
  bytes que `flynn/noise` y `snow` (`vectors/noise-ik.json`).
- `flynn/noise` v1.1.0 entrega las claves Split (`CipherState.UnsafeKey`) y el
  hash del handshake (`ChannelBinding`), y aborta ante un resultado DH formado solo por
  ceros. Claves efímeras fijas mediante `Config.Random`.
- `snow` 0.10.3 entrega el hash del handshake y las claves Split (feature
  `risky-raw-split`) y permite claves efímeras fijas. **No rechaza un resultado DH formado
  solo por ceros**; por eso la implementación en Rust introduce, mediante un resolver
  propio, un X25519 con esta comprobación.
- Encapsulación ML-KEM con aleatoriedad fija (fase 1b): Go
  `crypto/mlkem/mlkemtest.Encapsulate768`, Rust `ml-kem` 0.3
  `EncapsulationKey::encapsulate_deterministic` (sin la feature `hazmat`, solo documentada de
  forma oculta), JS `ml_kem768.encapsulate(ek, m)`. Con la aleatoriedad del sistema es
  exactamente Encaps según FIPS 203 (`m` aleatorio y después Encaps_internal). Las tres
  comprueban además `ek` según FIPS 203 (longitud y módulo).
- `snow` establece nuevas claves de transporte con `rekey_manually`; los nonces se quedan
  como están, es decir, 0 tras el handshake, como exige 4.1.

Verificado en el código (fase 2, 2026-12-20):
- La máquina de estados del Anexo E funciona como función pura en los tres lenguajes y lleva
  cada llamada, también kind 0; los créditos y la contrapresión están probados en Go, TS y
  Rust (el emisor se detiene tras 16 items, `CREDIT 8` tras el 8.º item recogido).
- `go test -race` necesita cgo y por eso no funciona en Windows sin compilador de C.
  Mientras no haya una CI en Linux, las ejecuciones repetidas de los tests sustituyen al
  detector de carreras.
- Fuzzing (2.7): Go hace fuzzing guiado por cobertura con `go test -fuzz`; TS y Rust usan
  un pequeño mutador propio con semilla fija, sin paquetes adicionales.
  `cargo-fuzz` necesita Rust nightly y libFuzzer y en Windows solo funciona de forma
  experimental. Ningún error en 7 objetivos (CBOR, frames, HELLO, manifiesto, ID de par,
  máquina de estados, desde 0.88 Multiaddr solo en Go). Los tres lenguajes deciden igual las
  1010 entradas del corpus de Go (`vectors/fuzz-corpus.json`; si para un objetivo falta el
  corpus local, `go run ./cmd/fuzzcorpus` conserva sus entradas anteriores).
- Para una futura CI en Linux: detector de carreras (Go), `cargo-fuzz` para Rust, cada noche
  10 min por objetivo de fuzzing y lenguaje, después regenerar `vectors/fuzz-corpus.json`
  (`go run ./cmd/fuzzcorpus`).
- Rust usa `ed25519-dalek` 3 y `curve25519-dalek` 5 (`to_montgomery`,
  `is_small_order`). Los tres lenguajes rechazan las claves no canónicas volviendo a
  codificar y comparar, porque las bibliotecas las aceptan al decodificar.
- ML-KEM: claves deterministas a partir de `d ‖ z` iguales en los tres lenguajes
  (Go `NewDecapsulationKey768`, Rust `ml-kem` 0.3 `from_seed`, JS `ml_kem768.keygen`).
- Interoperabilidad de la fase 2 (2.8): `node interop/run.ts` comprueba en las 18
  combinaciones Source y Sink con 10 000 items, Duplex, `notify`, cancelación y 100 streams
  cancelados (ningún handler se queda colgado), el lector lento (el emisor se detiene
  exactamente en la ventana de créditos, no se almacena nada en búfer) y 65 llamadas
  simultáneas; contra cada servidor, con frames en bruto, la violación de créditos
  (`ERROR 400`), exactamente un `ERROR 499` tras la cancelación, el mismo ID después sin
  frames mezclados, y los límites de conexiones de 9.2 (10 handshakes/s y 16 conexiones
  por IP). Duración de la ejecución: unos 2 min.
- `ERROR 429` solo se puede provocar con un conmutador de prueba: con los valores
  estándar, el llamante espera localmente a partir de la 65.ª llamada propia (6.5). Para
  ello, los pares de prueba fijan su propio límite en 128.
- El presupuesto de bytes (6.5, 9.2) solo lo comprueban los tests de cada lenguaje por
  separado; una prueba de carga entre lenguajes con items grandes pertenece a la fase 6.

Verificado en el código (fase 3, spike 3.0, 2026-12-20):
- Los tokens de Go, Rust y JS se deciden igual en los tres lenguajes en cuanto se rechazan
  los bloques con una versión distinta de 3 (8.2). Los ID de revocación
  coinciden.
- `biscuit-wasm` se carga en Node 24 sin flag. Con el import normal aparece una
  ExperimentalWarning; quien instancia el WASM por sí mismo (`biscuit_bg.js` y
  `snippets/…/inline0.js` como imports) no recibe ninguna. Al arrancar, la
  biblioteca escribe «biscuit-wasm loading» en la consola.
- Versión de bloque: Rust la comunica (`block_version`), JS no, Go solo lee la versión 3.
  Por eso los tres la comprueban ellos mismos en el Protobuf (8.2).
- Límites estándar: Go 1000 facts, 100 iteraciones, 2 ms; Rust y JS 1000 facts,
  100 iteraciones, 1 ms y además 1000 «steps», que Go no conoce. Se cuentan
  todos los facts, pero solo se comprueba cuando surgen nuevos; por eso 1200 facts locales
  pasan mientras el token no tenga ninguna regla (con más precisión en el paso 3.3, 9.2). Rust
  y JS tienen límites al leer (`DeserializationLimits`), Go no.
- Tiempo de ejecución de una comprobación con el parseo de las políticas: Rust unos 110 µs,
  JS unos 140 µs, Go unos 690 µs (el parser de Go es lento).

Verificado en el código (fase 3, paso 3.1, 2026-12-20):
- La misma comprobación previa (8.2) en los tres lenguajes con vectores comunes
  (`vectors/token-precheck.json`). Los tokens y una revocación (perfil `classic`) de
  `alligator-admin` se leen y deciden igual en Go y Rust
  (`vectors/tokens.json`, todas las políticas de 8.5).
- La firma del bloque authority (`revocation-id-0`, 8.11) la entregan las tres
  bibliotecas como primer ID de revocación. ML-DSA-65 en JS (`@noble/post-quantum`):
  firmar con contexto y de forma determinista para los vectores funciona.
- `biscuit-wasm` 0.7.0: `addCodeWithParameters` aborta con un panic de WASM ante bytes y
  fechas (8.3). Sin límites explícitos, la primera comprobación del test falla
  ocasionalmente por el límite de tiempo (9.2).

Verificado en el código (fase 3, paso 3.2, 2026-12-20):
- `node.json` y `access.datalog` (11.4, 8.4): TS, Go y Rust deciden igual los 38 casos de
  `vectors/config.json`, también los errores. Pares en los tres lenguajes arrancan
  desde el mismo archivo con el mismo ID de par y lo comprueban con `--check`.
- `\p{L}` (JS, Go) y `char::is_alphabetic` (Rust) no son iguales; por eso ASCII para los
  nombres (8.3).

Verificado en el código (fase 3, paso 3.3, 2026-12-20):
- Authorizer (8.3–8.5, 8.7) en los tres lenguajes con vectores comunes
  (`vectors/authorizer.json`: 8 secuencias con 76 pasos, facts para 6 llamadas): matriz
  de políticas, restricción de 8.6 con `arg`, token de otro par o de otro root,
  expiración, revocación, varios tokens y su número máximo, comprobación previa, tokens
  costosos, `access.datalog` grande, límite de tiempo, caché. Los tres deciden igual.
- biscuit-auth (Rust 7, `biscuit-wasm` 0.7) escribe `[…]` como array en bloques con
  versión 3; `==`, `!=`, `!==` y `||` dan la versión 4 o 6 (8.2).
- `biscuit-go` comprueba el límite de facts solo tras una iteración completa: un token con
  64 000 facts posibles cae allí en el límite de tiempo, en Rust y JS en el
  límite de facts (8.5). Una primera llamada en JS superó bajo carga (tests en paralelo) un
  límite de tiempo de 50 ms.
- ML-DSA-65 en Go desde la biblioteca estándar (`crypto/mldsa`, probado con Go 1.27.5):
  el sello (8.11) y el ID del root propio a partir de la semilla (8.1) son iguales byte a byte
  que en JS (`@noble/post-quantum`).
- Coste de una decisión nueva (2 tokens, 2 facts locales): JS 0,15–0,2 ms, Go
  0,13 ms; desde la caché JS 3 µs, Go 0,24 µs.

Verificado en el código (fase 3, paso 3.4, 2026-12-20):
- Transmisión (7.1, 8.7, 8.10) en los tres lenguajes: tokens del HELLO desde el
  almacén o con `$token`, `$present`, holder al presentar, almacén `tokens/`
  (11.4), modo cerrado con plazo, 403 por método de aplicación. Interoperabilidad en el perfil
  `classic`: token del admin (JS), cada lenguaje como cliente y como servidor (9/9): sin
  token cerrado, con token en el HELLO permitido o 403, presentado después con `$present`.
- Sin la comprobación del holder, un par con tokens ajenos habría ocupado plazas y contado
  como admitido (8.7, 8.10).
- En JS no bastaba un token de sondeo sencillo: la primera comprobación real aún necesitó
  13 ms y se rechazó por el límite de tiempo (9.2).
- A partir de la segunda conexión, el token viene del almacén; la admisión ya no necesita
  entonces ninguna llamada a `$token`.

Verificado en el código (fase 3, paso 3.5, 2026-12-20):
- Revocación (7.1, 8.8, 11.4) en los tres lenguajes: comprobación estricta contra
  `vectors/revocation.json` (Rust solo `classic`), almacén `revocations/`, respuestas
  a `$revocations` y consulta por root. Interoperabilidad en el perfil `classic`: entrada en el
  cliente, el servidor consulta cada 300 ms, después `ERROR 403`, cada lenguaje como
  cliente y como servidor (9/9).
- Una entrada classic tiene 183 bytes (payload 109; con `until = 0` 179), una entrada pq
  3540 bytes (payload 143). Una consulta sin novedades cuesta un CALL y un DONE.
- Encontrado: en Rust el plazo de admisión desconectaba también a un par ya admitido
  cuando su único token se revocaba antes de que venciera el plazo (conexión cerrada en
  lugar de 403); en Go el temporizador podía dispararse aún justo después de pararlo. Ahora
  el plazo solo vale hasta la admisión (8.10).
- Interoperabilidad: el servidor recuerda las revocaciones entre conexiones; por eso cada
  combinación necesita un token propio.

Verificado en el código (fase 3, paso 3.6, 2026-12-20):
- Registro de auditoría (9.3, 11.4, 14.3) en los tres lenguajes con los mismos bytes frente a
  `vectors/audit.json`: seudónimos, 23 direcciones (notación y truncado, también
  ceros a la izquierda, `::1.2.3.4`, zonas), 5 entradas y una secuencia de 16 pasos
  (limitación de tasa con `dropped`, truncado a los 7 y borrado a los 30 días). Go (`netip`)
  y Rust (`std::net`) parsean como el parser propio en TS.
- Entradas de conexiones reales: 403, NOTIFY prohibido, token de un root ajeno,
  plazo de admisión, tasa de handshakes, longitud 0 y frame roto. Interoperabilidad: cada
  servidor escribe su log en disco, TS lee los archivos de TS, Go y Rust
  (3/3).
- Encontrado en la interoperabilidad: la «fase 2» falló una vez en el perfil `pq` (Go → Go)
  porque las comprobaciones anteriores necesitaban más de 10 handshakes por segundo e IP; el
  servidor rechazó con razón según 9.2. La ejecución espera ahora una ventana. Una entrada
  `rejected rate` habría mostrado el motivo de inmediato.

Aceptación de la fase 3 (PLANUNG 5.3, 2026-12-20, perfil `classic`, `interop/run.ts`):
- Ejemplo de 8.9 en las 9 combinaciones: token con `group("admins")`, `right("echo")`
  y expiración, en el nodo `group_prefix("admins", "contacts.")` y
  `group_right("admins", "lb.addrs")`; `contacts.put`, `lb.addrs` y `echo` permitidos,
  `callback` 403.
- Token con `!=` (versión de bloque 6): cada servidor lo rechaza con `precheck:version`
  (8.2), no entrega ningún manifiesto y cierra tras el plazo; en el registro de auditoría de
  los tres lenguajes, la misma entrada. El admin no puede generar un token así.
- Pruebas de seguridad (PLANUNG 8.6) mediante los vectores comunes en los tres lenguajes:
  matriz de políticas (`authorizer.json`, `tokens.json`), token de otro par,
  expirado, restringido, revocado (`revocation.json`), bytes basura, demasiado grande,
  demasiados bloques (`token-precheck.json`), reglas costosas y límite de tiempo (S4), modo
  cerrado (S2).
- Sin derechos, con el plazo estándar: ningún manifiesto, cerrado tras 9997–10 022 ms
  (medido en el par desde el final del handshake, más el tiempo de propagación).
- Conexión en caliente con un token: handshake de 240 en lugar de 222 bytes (+18, como se
  calcula en 4; el criterio no tiene margen), 4 mensajes en cada sentido como sin token,
  ningún `$token`.

Verificado en el código (fase 3b, paso 3b.0, 2026-12-20):
- Nodos a partir de `node.json` (11.4) en los tres lenguajes (`nodeFromConfig`): roots y
  root propio, modo, `access.datalog`, todos los límites incluido `admissionS`, almacenes
  `tokens/`, `revocations/`, `audit/`; las revocaciones almacenadas rigen tras el reinicio
  antes de la primera llamada. Interoperabilidad: cada servidor solo con `--config`, ejemplo
  8.9 en 9/9 combinaciones, sin token desconectado tras 1 s (`admissionS: 1`), después un
  token en `tokens/` y un `audit/` válido.
- `idleTimeoutS = 0` significa «nunca»; las bibliotecas lo expresan de forma distinta (TS 0,
  Go negativo, Rust `None`), `nodeFromConfig` lo traduce.
- Fijos y no incluidos en `node.json`: tamaño del almacén de tokens (10 000), tasa del
  registro de auditoría (100/s), intervalo de consulta de las revocaciones (15 min).

Verificado en el código (fase 3b, paso 3b.1, 2026-12-21):
- `admin.status`, `admin.peers` y `admin.log` en los tres lenguajes, con `live`.
  `admin.log` lee los archivos diarios; lectura y suscripción para `live` sin huecos.
  Interoperabilidad: cada servidor con `--config` ofrece los métodos; con un token
  `right_prefix("admin.")` las 9 combinaciones responden igual (estado, conexión del
  llamante, 6 entradas en el log).

Verificado en el código (fase 3b, paso 3b.2, 2026-12-21):
- API de administración de escritura (11.1) en los tres lenguajes, ID 43–54; los cambios
  surten efecto de inmediato y tras el reinicio siguen en `node.json`, `access.datalog` y
  `held/`. Protección contra la toma de control en el authorizer (`adminRemote`, solo
  `right($m)`). Interoperabilidad con `adminRemote: true`: con `right_prefix("admin.")`,
  `admin.roots.ls` y `admin.config.set` dan 403, con un token que los nombre con `right("…")`
  se permiten; las 9 combinaciones y el reinicio dan las mismas líneas.
- Go y Rust escriben las claves de `node.json` en orden alfabético, TS conserva el
  orden (11.4 permite ambas cosas).
- Bajo carga (suite de tests completa, interoperabilidad en paralelo), la evaluación de
  Datalog superó algunas veces los 5 ms de tiempo de reloj y dio un 403 falso; los tests
  ponen `datalogTimeMs` en 1000.

Verificado en el código (fase 3b, paso 3b.3, 2026-12-21):
- Transporte local (11.1) en los tres lenguajes con el mismo handshake: named pipe de Windows
  (Go mediante `golang.org/x/sys/windows`, Rust mediante `tokio::net::windows::named_pipe`
  sin otro paquete, TS mediante `node:net`), si no, socket Unix. Un nodo recién creado sin
  roots: a través de la red, `admin.roots.add` y `admin.config.set` dan 403 incluso con un
  token del root propio, en local se permiten sin token; el nuevo root vale de inmediato a
  través de la red. Un cliente que espera otro nodo fracasa en el handshake; un
  segundo nodo en la misma dirección no arranca. Interoperabilidad: las 9 combinaciones
  añaden en local un root y lo eliminan, con la misma línea.
- La pipe en Go es de construcción propia (entrada/salida solapada); un plazo establecido de
  nuevo durante una operación solo surte efecto en la siguiente. Basta, porque los plazos
  solo se establecen en el handshake.
- En Rust la conexión transporta ahora un flujo de bytes cualquiera; no hay diferencia
  medible.

Verificado en el código (fase 3b, paso 3b.4, 2026-12-21):
- Comprobación contra esquemas (7.2) en los tres lenguajes con los mismos 60 vectores; el
  nodo comprueba `args` después de la autorización y envía `ERROR 400` con la ruta. A través
  de la red, sin derecho, 403 también con argumentos erróneos; en local, 400. Descripciones de
  los 15 métodos de administración: 1940 bytes, los mismos bytes en todos los lenguajes; en la
  interoperabilidad, el hash de `$describe` es igual en las 9 combinaciones.

Verificado en el código (fase 3b, paso 3b.5, 2026-12-21):
- `alligator-admin node …` (TS) contra nodos recién creados en JS, Go y Rust: root, identidad
  del admin, token `right_prefix("admin.")` y nodo solo con la línea de comandos; en local
  sin token roots, grupos, configuración (con una infracción del esquema), tokens y
  revocaciones; a través de la red se permite leer, `admin.roots.add` 403 (protección contra
  la toma de control). Las salidas son iguales en los tres lenguajes.
- Más de 10 comandos locales por segundo hacían fracasar el handshake en silencio, porque las
  conexiones locales contaban juntas como una sola dirección; de ahí 9.2 y 11.1 en 0.35.

Verificado en el código (fase 3b, paso 3b.6, 2026-12-21):
- `admin.privacy.export` y `.delete` (14.4) en los tres lenguajes: un par con dos
  tokens y una llamada prohibida, acceso, un token revocado, supresión (2
  tokens, permanece 1 revocación), después 403 en la misma conexión; la supresión se puede
  repetir. ID de revocación directamente del Protobuf, iguales a los de las bibliotecas
  Biscuit.
- `alligator-admin node privacy export|delete` contra nodos en JS, Go y Rust con
  líneas iguales; tras la supresión, el admin vuelve a presentar su token (no hay
  revocación).

Verificado en el código (aceptación de la fase 3b, 2026-12-21, perfil `classic`,
`admin/src/abnahme.test.ts`):
- Un root recién creado y tres nodos recién creados (JS, Go, Rust) solo con `alligator-admin`:
  emitir token, `echo` permitido, revocación a cada nodo, después `403`.
- Protección contra la toma de control: a través de la red con `right_prefix("admin.")`,
  `admin.roots.*` y `admin.config.set` dan `403`, leer funciona.
- 19 llamadas de los 17 métodos `admin.*` a través del transporte local con los mismos
  bytes CBOR en los tres lenguajes (sin los campos de «respuestas idénticas» de 11.1),
  también códigos, mensajes y `$describe`; cada método con argumentos no válidos
  `400 args[0]: …`. Encontrado: `admin.roots.remove` con un ID de root no válido daba en JS
  404 en lugar de 400 (corregido, 11.1).
- La interoperabilidad completa en ambos perfiles, después, sin cambios y en verde (18/18).

Verificado en el código (fase 4b, paso 4b.6, 0.76, 2026-12-21), en un entorno de pruebas
Docker con NAT real (`node interop/docker-nat.ts`: un contenedor con network namespaces,
red pública con el relay R en Go y los ayudantes H1 en Rust y H2 en TS, dos redes
privadas detrás de `iptables` MASQUERADE, `miniupnpd` en NAT2), además en TS, Go y Rust un
test más cada uno para 8.10 y en Go y Rust una comprobación más cada uno para
`node.nat.sync`:
- NAT independiente del punto final: A Go → B Rust y A Rust → B Go se conectan a través de R
  y después directamente (hole punching de 8 a 14 ms después del relay); `echo` va directo.
- NAT simétrico (`--random-fully`): A Go → B Rust se queda en el relay tras 3 intentos,
  `echo` sigue yendo por él.
- A TS → B Go y A Go → B TS: a través del relay; TS no hace punching (`404`).
- Mapeo de puertos: B en Rust, Go y TS con `"portMapping": true` detrás de NAT2 obtiene el
  reenvío de `miniupnpd`, A marca a B directamente por la dirección pública, al terminar el
  reenvío desaparece de nuevo.
- Encontrado y corregido: B descartaba `node.nat.sync` (authorizer en `NOTIFY`, 13.4); B no
  conocía su IP pública detrás de NAT (13.4, D5); Go escuchaba en `0.0.0.0` por ambos
  protocolos y perdía los candidatos IPv4 (13.4); un nodo en modo cerrado cortaba tras 10 s
  su propia conexión con el relay (8.10); `alligator run` no borraba el reenvío con Ctrl+C
  (13.2).

Verificado en el código (fase 4b, paso 4b.6b, 0.77, 2026-12-21), en TS 3 tests más y en el
entorno Docker de 4b.6 (11 escenarios en verde):
- NAT independiente del punto final: A TS → B Go, A Go → B TS, A TS → B Rust y A TS → B TS
  se conectan a través de R y después directamente (hole punching de 39 a 93 ms después del
  relay, con sonda); `echo` va directo. Go ↔ Rust sin cambios, directo.
- NAT simétrico: A TS → B Go se queda en el relay tras 3 intentos (15 s), `echo` sigue
  yendo por él.
- Loopback (Windows y Linux): A y B en TS a través de un relay en TS, después directamente
  por las direcciones de escucha; A es el iniciador Noise, la conexión por relay se cierra de
  forma ordenada. `node.nat.punch` sobre TCP da `403`; reglas para candidatos y destinos.
- Verificado antes: el simultaneous open con Node 24 en Linux funciona cuando los SYN ajenos
  se descartan en silencio; en loopback y en Windows no (RST inmediato o
  `ECONNREFUSED`). Desde el mismo puerto, en Linux caben varias conexiones a la vez, en
  Windows solo una (`EADDRINUSE`); tras el cierre, el puerto vuelve a poder usarse de
  inmediato en ambos.
- Encontrado y corregido: una conexión tardía de B al puerto de escucha de A se quedaba,
  tras el éxito, colgada hasta el plazo del handshake; A cierra ahora tales conexiones hasta
  el plazo (13.4).

Verificado en el código (fase 4b, paso 4b.6d, 0.78, 2026-12-21), en TS, Go y Rust un
test más cada uno y 68 vectores de configuración (4 nuevos):
- `"nat": {"dialback": false, "punch": false}`: `node.nat.observed` funciona,
  `node.nat.dialback` y `node.nat.punch` dan `404`; el hole punching en sí no está
  preparado (TS).
- `"nat": false` elimina ahora también `node.nat.punch`.
- Vectores: entradas sueltas, entrada desconocida (`nat.<name>` `unknown`), tipo erróneo
  (`nat.<name>` `type`), lista en lugar de objeto (`nat` `type`); la configuración comprobada
  muestra `nat` siempre como objeto.
- Encontrado (abierto, 4b.7): en Go la conexión por relay, tras un hole punching con éxito,
  no se cierra hasta pasado el plazo de 5 s (cierre ordenado según 6.6); en TS, de inmediato.
- Corregido (2026-12-22): Go cierra ahora la conexión reenviada tras un hole punching con
  éxito, igual que TS y Rust, en cuanto no queda nada abierto. El retraso hasta el tope de
  5 s venía del nodo relay (Go): sus handlers esperaban al limpiar una lectura que no
  terminaba hasta el cierre forzado. El hallazgo de 4b.6d queda así resuelto.

Verificado en el código (fase 4b, paso 4b.6c, 0.79, 2026-12-21), en TS, Go y Rust un
test más cada uno (ayudante por candidato) y tests ampliados para los candidatos; entorno
Docker de 4b.6 con IPv6 (PLANUNG J8), 21 escenarios en verde:
- IPv4 detrás de NAT simétrico, IPv6 detrás de un firewall sin NAT (hacia dentro solo
  `ESTABLISHED,RELATED`): A Go → B Rust, A Rust → B Go, A TS → B Go, A Go → B TS y
  A Rust → B TS se conectan a través de R (IPv4) y después directamente por IPv6
  (`[2001:db8:2::10]:…`), hole punching de 9 a 242 ms; `echo` va directo. Si el
  primer SYN de B llega al firewall de A antes que el de A, el firewall lo descarta y TCP
  lo repite al cabo de 1 s: entonces, en torno a 1 s.
- El firewall descarta todo lo entrante por IPv6: A Go → B Rust se queda en el relay tras
  3 intentos (15 s), `echo` sigue yendo por él.
- Alcanzabilidad: B con H1 y H2 por IPv6 y R por IPv4 informa en Go, Rust y TS
  `private` (el candidato IPv4 solo ve a R y queda sin verificar, J5); con el puerto 4100
  abierto a mano, B (Rust) informa `public`, y A marca a B directamente por IPv6 sin relay.
- Los 11 escenarios de 4b.6 y 4b.6b siguen en verde; R, H1 y H2 escuchan ahora en
  ambas familias con el mismo puerto.
- Encontrado y corregido: escuchar en `::` era dual-stack en los tres lenguajes (Go también
  en `0.0.0.0` sin hole punching), una segunda entrada con el mismo puerto fallaba
  (J1); Rust no conocía para `::` ninguna dirección IPv6 propia (J2); la alcanzabilidad
  preguntaba por candidatos IPv6 a ayudantes a través de IPv4 (`403`) y se quedaba en
  `unknown` (J5); candidatos con puertos de la otra familia (J6). En el entorno de pruebas,
  cada `nattest init` dejaba otro token en `held/`; tras 9 ejecuciones en el contenedor de
  depuración ya no cabía en las 8 plazas del HELLO y todo handshake fallaba; `init` ahora
  vacía `held/`.
- Encontrado (abierto, protocolo): un marcador que tras el handshake no envía nada durante
  10 s es desconectado por un aceptante en modo cerrado, incluso si su HELLO nombra tokens
  válidos: el aceptante solo puede pedir `$token` después del primer mensaje de transporte
  del marcador (B7) y corta tras el plazo (8.10). En el entorno de pruebas esto afectó a B
  (Go) con H2 (TS) en el primer contacto, aproximadamente una de cada dos ejecuciones, según
  que la reserva en el relay provocara antes por casualidad un mensaje. Los drivers llaman
  ahora a `$manifest` después de `connect`, como una aplicación que usa la conexión.
  Propuesta: el marcador envía justo después del handshake un mensaje vacío (PAD) cuando su
  HELLO nombra refs de tokens.

Verificado en el código (fase 4b, paso 4b.7, 0.80, 2026-12-22), aceptación de la fase 4b:
medición en el entorno Docker de 4b.6 (PLANUNG AM1–AM6), los 21 escenarios en verde, medida
después de la corrección en Go del cierre de la conexión por relay (R es Go). Contado en A,
el marcador, en el namespace de A: bytes en el cable con cabeceras IP y TCP, ambos sentidos
juntos. A y B ya mantienen su reserva en R; perfil `classic`; una ejecución por escenario.
«Hasta relay»: marcado a través del relay y un `echo`; «hasta directo»: hole punching y un
`echo`, directo o (si falla) a través del relay.

| Escenario | hasta relay ms | vía R | hasta directo ms | vía R | hacia B | resto | directo |
|---|---|---|---|---|---|---|---|
| eim: A Go → B Rust | 33 | 4324 | 17 | 1688 | 2342 | 148 | sí |
| eim: A Rust → B Go | 145 | 4084 | 12 | 1554 | 2156 | 148 | sí |
| sym: A Go → B Rust | 17 | 3762 | 15013 | 3598 | 900 | 500 | no |
| eim: A TS → B Go | 30 | 3624 | 40 | 3164 | 2156 | 148 | sí |
| eim: A Go → B TS | 68 | 3592 | 55 | 1554 | 1970 | 296 | sí |
| eim: A TS → B Rust | 51 | 3946 | 51 | 3216 | 1970 | 148 | sí |
| eim: A TS → B TS | 65 | 3486 | 93 | 3164 | 1970 | 296 | sí |
| sym: A TS → B Go | 32 | 3454 | 15090 | 9234 | 900 | 1252 | no |
| ip6 fw: A Go → B Rust | 66 | 4566 | 36 | 1606 | 2536 | 292 | sí |
| ip6 fw: A Rust → B Go | 28 | 3876 | 10 | 1554 | 2536 | 292 | sí |
| ip6 fw: A TS → B Go | 38 | 3820 | 234 | 3232 | 2534 | 292 | sí |
| ip6 fw: A Go → B TS | 29 | 3592 | 69 | 1570 | 2616 | 440 | sí |
| ip6 fw: A Rust → B TS | 62 | 4028 | 57 | 1570 | 2616 | 440 | sí |
| ip6 descarta todo: A Go → B Rust | 34 | 3928 | 15017 | 3464 | 2100 | 916 | no |

- Hasta la conexión a través del relay: de 17 a 145 ms y de 3,5 a 4,6 kB, todo vía R
  (`node.relay.connect`, handshake Noise con B a través del relay, un `echo`).
- Hasta la conexión directa: hole punching de 10 a 93 ms, una vez 234 ms (A en TS por
  IPv6). Vía R, de 1,6 a 1,7 kB (`node.nat.punch`, `node.nat.sync`, cierre de la
  conexión por relay), con A en TS 3,2 kB, porque TS antes averigua mediante una conexión de
  sonda a R la dirección de su puerto X (X1). Directo hacia B, de 2,0 a 2,6 kB (handshake,
  `echo`, cierre). Resto de 148 a 440 B a otras direcciones, probablemente intentos hacia
  otros candidatos de B que no son alcanzables (no comprobado uno por uno).
- En total, desde el marcado hasta la conexión directa: de 38 a 272 ms y de 7,4 a 9,9 kB.
- Si el hole punching falla (NAT simétrico, el firewall IPv6 descarta todo): tras 3
  intentos, de 15,0 a 15,1 s; vía R de 3,5 a 3,6 kB, con A en TS 9,2 kB (en cada intento una
  nueva sonda de X); de 0,9 a 2,1 kB de SYN hacia B que no llegan; resto de 0,5 a 1,3 kB.
- Los valores oscilan entre ejecuciones en algunas decenas de ms: una ejecución de prueba
  antes de la corrección en Go dio de 23 a 74 ms hasta el relay y bytes dentro de
  aproximadamente un 10 % de esta tabla.

Verificado en el código (fase 4c, paso 4c.6b, 0.94, 2026-12-22), en TS, Go y Rust cada uno
con tests propios (`invite-devices.test.ts`, `invite_devices_test.go`,
`rust/tests/invite_devices.rs`) y cruzados, en cada perfil con tres nodos H, L y B:
- H invita a L con `device`: ambos tienen el root del otro con ámbito `visitors` en
  `roots` y el otro dispositivo en `invites/devices`; `admin.invites.devices` lo muestra.
- H invita a B (`mutual`, 1 h): `anywhere` queda activado sin indicarlo, B recibe `devices`
  con L y lo escribe en `.from`; B llama con el token de H también en L.
- C canjea en H y L; la revocación en L surte efecto de inmediato también en H. Avisos de
  pares que no son dispositivos propios: `403` `not an own device`.
- H detenido: B renueva en L y recibe un token del root de L con `devices` = H, que
  vale en L; L tiene para ello un registro de datos propio.
- Una revocación en L mientras H está detenido espera (`waiting` 1) y sale en el siguiente
  contacto.
- «H perdido» en L: `revoked` 1, `waiting` 0 (B avisado de inmediato), `roots` vacío,
  H marcado como perdido; B revoca su contratoken para H y anota H en `.from` como
  `lost`. Una segunda vez, `400` `device already lost`; un no dispositivo, `404`
  `unknown device`. H, con identidad propia y tokens propios, ya no puede declarar a L como
  perdido ni avisar de nada a B.
- Interoperabilidad (`interop/devices.ts`): tres nodos reales en las rotaciones
  (H, L, B) = (ts, go, rust), (go, rust, ts), (rust, ts, go) en ambos perfiles,
  48 comprobaciones.
- Hallazgo (PLANUNG IG5): L no conoce el `valid-s` de H y cuenta con 90 días. Hallazgo
  (IG9): en modo cerrado, un contacto no admitiría al otro dispositivo sin token;
  por eso los dispositivos propios y los nodos que invitan quedan admitidos (sin derechos).
  Hallazgo (IG13): L solo conoce sus propios contactos.

Verificado en el código (fase 4c, paso 4c.6, 0.86, 2026-12-22), en TS, Go y Rust cada uno
con tests propios (`invite-renew.test.ts`, `invite_renew_test.go`,
`rust/tests/invite_renew.rs`) y cruzados:
- En ambos perfiles con `valid-s` 1 h: recién emitido, `node.invite.renew` da `403`
  `not due`, también con `token-ref`; un argumento erróneo, `400` `[? token-ref]`; B aún no
  renueva.
- Con el canje en A en el último tercio (quedan 15 de 60 minutos) y el reloj de B 45 minutos
  adelantado, B renueva por sí mismo a través de la conexión abierta: el token antiguo, junto
  con `.root` y `.from`, desaparece de `held/`, el nuevo tiene el grupo `visitors` y un plazo
  de algo más de una hora, el registro de datos en A tiene dos tokens. Justo después no hay
  un segundo intento. A través de una conexión nueva con el token nuevo, echo funciona.
- Un token ajeno (otro root, admitido en A): `403` `no redemption`.
- `admin.invites.revoke` devuelve 2 entradas (token antiguo y nuevo), después `403`
  `no redemption`.
- Interoperabilidad (`interop/invite.ts`), los 9 pares en ambos perfiles, 180 comprobaciones:
  además, demasiado pronto `403` `not due`; con el registro de datos de A en el último tercio,
  un token nuevo del mismo ID de root, dos tokens en el registro de datos, echo con el token
  nuevo.
- Hallazgo (PLANUNG IR2): B puede tener varios tokens de A; por eso `[? token-ref]`.
  Hallazgo (IR7): `Code()` de biscuit-go omite el primer bloque; Go lee el plazo de
  `String()`. Hallazgo (IR9): en el perfil `pq`, cada cliente nuevo sin la clave estática
  necesita hasta tres handshakes (4.1); la prueba de interoperabilidad superaba así los 10
  handshakes por segundo (9.2) y fija en A `handshakeRate` 100.

Verificado en el código (fase 4c, paso 4c.5, 0.85, 2026-12-22), en TS, Go y Rust cada uno
con tests propios (`invite-confirm.test.ts`, `invite_confirm_test.go`,
`rust/tests/invite_redeem.rs`) y cruzados:
- Hook de la biblioteca: ve a B con el mismo número de comparación que B tiene en el
  resultado (y que da `inviteSas(code, A, B)`); tras el sí, B llama de inmediato al grupo.
  B otra vez: sin segunda pregunta. El no da a B `403` `invite`, el uso se conserva.
- API de administración con espera corta (0,4 s y 1,5 s): sin respuesta, `403` y en la
  auditoría exactamente `declined <id>`; `admin.invites.pending` muestra el canje en espera
  con par y número, `.confirm` con un ID de par ajeno da `404` `no waiting redemption`, con
  un ID roto `400`, con el correcto lo deja pasar; después, `pending` está vacío.
- Contrainvitación en ambos perfiles: B tiene un registro de datos con el bit `mutual` y un
  canje para A, A tiene el token en `held/` con `.root` y con él llama a echo en B a través de
  una conexión propia (otro método, `403`); una nueva aceptación usa el mismo registro de
  datos; sin el bit, `back: false`; `back-groups` fuera de `invite.groups`, `400`
  `back-groups[0]: scope`; si el canje falla (invitación agotada), el nuevo contratoken queda
  revocado y su registro de datos eliminado.
- `back` en A: holder erróneo `400` `back rejected: holder`, ID de root erróneo
  `back rejected: root`, forma errónea `back must be [root-id, token-result]`, todos sin
  consumir uso; correcto, `ok` y en `held/`.
- `vectors/schema.json`: `admin.invites.pending`, `.confirm` y `.accept` con `sas` y
  `back` (ahora 25 descripciones).
- Interoperabilidad (`interop/invite.ts`), los 9 pares en ambos perfiles, 162 comprobaciones:
  además, `back-groups` sin el bit se ignora, `confirm` con `mutual` mediante `pending` y
  `confirm` con el mismo número en A y B, A llama con el contratoken a `node.load.get` en B
  (`admin.status` `403`), rechazar da a B `403` `invite`, `back` con holder erróneo `400`.
- Hallazgo (PLANUNG IC1): un token no lleva su clave root; `back` necesita el
  ID de root. Hallazgo (IC8): cada aceptación deja una conexión abierta; aceptar varias
  veces puede ocupar las 4 conexiones por par (9.2). Hallazgo (IC9): un root con ámbito nunca
  concede `admin.*` (8.5), tampoco con el contratoken.

Verificado en el código (Fase 4c, paso 4c.4, 0.84, 2026-12-22), en TS, Go y Rust, cada uno con
pruebas propias (`invite-redeem.test.ts`, `invite_redeem_test.go`,
`rust/tests/invite_redeem.rs`) y de forma cruzada:
- En ambos perfiles: B acepta y, a través de la conexión del canje, llama de inmediato al
  método del grupo (admitido sin `$present`); otro método devuelve `403`; `held/`
  tiene el token y `.root` con el ID del root; al registro de datos no le queda ningún uso y
  tiene un canje. B otra vez: el mismo token, ningún segundo canje. En el perfil `pq` el
  primer contacto tiene éxito sin `static-ek` en la invitación.
- C con el código agotado, uno aleatorio, uno caducado y uno
  borrado: cada vez `403` `invite`. Tras estos 5 intentos fallidos, incluso un código válido
  desde la misma IP devuelve `429`. Argumentos erróneos (15 bytes, ninguno, 40 bytes)
  devuelven `400`.
- Cuatro canjes simultáneos de una invitación con `uses: 1`: tiene éxito exactamente uno,
  tres reciben `403`.
- Plazo en suspenso: con `admissionS` = 1 y un canje que dura 1,5 s, la conexión permanece
  abierta y después queda admitida. Las cargas útiles de HELLO de ambos lados no contienen
  el código. El registro de auditoría tiene exactamente `invite` con `ok <id>`.
- `admin.privacy.export` muestra el canje; `admin.invites.revoke` devuelve 1 entrada, la
  conexión abierta recibe después `403`, el registro de datos ya concluido está borrado, una
  segunda revocación devuelve `404`. `admin.privacy.delete` de otro par elimina su canje e
  informa `deleted.invites` = 1 y `retained.revocations` = 1.
- Sin `invite` y a través del transporte local, `$invite` devuelve `404`.
- `admin.tokens.put` con ID de root en el perfil `pq`: sin ID de root `token rejected: root`,
  holder ajeno `token rejected: holder`, ID de root defectuoso `not a valid root ID`;
  válido con `.root`, que `.remove` borra también.
- `vectors/manifest.json`: 6 válidos (ID 2^20 − 1 y 2^21 en lugar del anterior 2^20), 21
  no válidos (nuevos: 2^20 y 2^21 − 1), `invalid_encode` con los ID 7 y 2^20; los tres los
  rechazan por igual. `vectors/schema.json`: `admin.tokens.put` con `root-id`,
  `admin.invites.revoke` y `.accept` (ahora 23 descripciones).
- Interop (`interop/invite.ts`): A como par en cada lenguaje, B como nodo en ejecución en
  cada lenguaje (TS, Go, `alligator run`), los 9 pares en ambos perfiles, 90 comprobaciones:
  B acepta mediante `admin.invites.accept`; con el seed de B y el token de `held/` se permite
  echo y otro método da `403`, aceptar de nuevo devuelve la misma referencia, otro par con el
  código recibe `403` `invite`.
- Hallazgo: Rust dejaba correr el plazo de admisión después del canje, antes de admitir a
  B; con el plazo casi vencido, el nodo habría podido cerrar entretanto. Ahora, como en TS y
  Go, primero se admite y luego se deja seguir corriendo (8.10).
- Hallazgo (PLANUNG IE13): el caso de manifiesto «ID grandes», válido hasta ahora, usaba 2^20.

Verificado en el código (Fase 4c, paso 4c.3, 0.83, 2026-12-22), en TS, Go y Rust contra
los mismos vectores:
- `vectors/invite.json` tiene `records` (2 registros de datos, uno con todos los campos y dos
  canjes) e `invalid_records` (13: longitud errónea, `code-hash` con 31 bytes, ningún grupo
  o 5 grupos, nombres de grupo no válidos, número negativo, tipos erróneos, canje con 4
  elementos o ID de par no válido, token con 3 elementos, no determinista).
- `vectors/config.json` tiene 7 casos más (ahora 81): `invite` con y sin `confirm`,
  `null`, todos los errores en un objeto, sin `groups`, 17 grupos, no es un objeto.
- `vectors/schema.json`: descripciones de `admin.invites.ls`, `.create`, `.remove` y
  `.root` (ahora 21); `vectors/audit.json`: una entrada `invite`.
- Token del root de invitaciones en ambos perfiles: comprobación previa, holder, grupos,
  caducidad y comprobación de `node` en el texto del bloque authority, sin `node` con
  `anywhere`, sello en el perfil `pq`; se rechazan holder no válido, ningún grupo, nombre no
  válido y plazo demasiado largo. Entrada de revocación del root de invitaciones válida según
  8.8 (en el perfil `pq` con ambas firmas).
- API de administración en los tres lenguajes a través de la red: `admin.invites.root`,
  `root.seed` con 64 caracteres hexadecimales, el root de invitaciones no está en
  `admin.roots.ls`; diez entradas no válidas de `.create` devuelven `400`; la invitación
  tiene ID de par, flags, una dirección y un `id` que coincide, el registro de datos contiene
  el `code-hash` pero no el código; `device` establece `mutual` y `net`; `.ls` sin código;
  tras el reinicio, las mismas invitaciones y el mismo root; `.remove` con `404` y `400`; un
  token del root de invitaciones permite el grupo dentro del ámbito, no el de fuera, y con un
  `node` ajeno nada; tras `admin.revocations.put` con su revocación, `403`. Sin `invite`:
  `.create` y `.root` `400`, `.ls` vacío, sin carpeta `invites/`.

Verificado en el código (Fase 4c, paso 4c.2, 0.82, 2026-12-22), en TS, Go y Rust contra
los mismos vectores:
- `vectors/authorizer.json` tiene 2 secuencias más (ahora 11 con 102 pasos), con un
  root con ámbito `["chat"]` y los mismos tokens en un root sin ámbito: grupo dentro del
  ámbito permitido (`group_right` y `group_prefix`), grupo fuera `403`, `right` y
  `right_prefix("")` de un root con ámbito no permiten nada, un grupo del ámbito que
  `access.datalog` asigna a `admin.status` sigue siendo `403`, igual que
  `admin.roots.add`; `check if node(…)` con ID de par ajeno `403`. Sin ámbito, los mismos
  tokens permiten todo salvo el `node` ajeno.
- `vectors/config.json` tiene 6 casos más (ahora 74): roots con ámbito, 16 grupos, 17
  grupos, todos los errores en un objeto, duplicado y `classic` en el perfil `pq` con
  ámbito, `roots` no es un array.
- `vectors/schema.json`: nuevas descripciones de `admin.roots.ls` y `.add`.
- API de administración en los tres lenguajes a través de la red: `admin.roots.add` con
  `groups` (vacío, duplicado, no válido `400`), sin `groups` el ámbito se mantiene,
  `admin.roots.ls` con objeto, un ámbito nuevo surte efecto de inmediato, tras el reinicio
  sigue vigente, tras `.remove` el token deja de valer. `alligator node roots add …
  --group g` y `ls` en la prueba del comando.

Verificado en el código (Fase 4c, paso 4c.1, 0.81, 2026-12-22), en TS, Go y Rust contra
`vectors/invite.json` (de Go): 8 invitaciones válidas (ambos perfiles, solo ID de par, IPv4,
relay, dispositivo propio con `net`, bits de flags desconocidos) se generan y se leen de forma
idéntica byte a byte, con `code-hash` e `id`; la generación rechaza 2 legibles pero demasiado
largas (16 direcciones, `net` con 200 bytes); 3 casos de selección de direcciones; 7 alias
(mayúsculas y minúsculas, espacios en blanco exteriores, enlaces con `alligator://`, esquema
propio y `https://…#`); 34 no válidas (entre otras, espacios en blanco interiores,
`static-ek`, código con 15 y 17 bytes, no determinista, ticket `alg1`, mayor de 1 KB, `net`
vacío y de 257 bytes, plazo y flags 2^53, enlace `https` con la invitación en la ruta o en la
consulta); 4 números de comparación. En Rust, cada invitación generada, escrita en mayúsculas,
cabe en un código QR de versión 10 (corrección de errores M); la más larga (`pq` con relay)
tiene 291 caracteres.

Verificado en el código (Fase 4b, paso 4b.5, 0.75, 2026-12-21), en Go y Rust 2 pruebas más
en cada uno, en TS una comprobación:
- A y B solo se conocen a través de un relay; tras `HolePunch`/`node_hole_punch`, A tiene una
  conexión TCP directa con B (ID de par correcto, `echo` funciona) que sobrevive a la que
  pasa por el relay.
- `node.nat.punch` a través de TCP devuelve `403`; candidatos con loopback solo cuando se
  escucha en loopback; multicast, link-local y el puerto 0 se descartan; `dns`, lista vacía
  y 9 entradas son erróneos. En TS, `node.nat.punch` devuelve `404`.
- Encontrado: en Windows, un socket solo puede compartir el puerto de un listener si el
  listener también tiene `SO_REUSEADDR` (si no, `WSAEACCES`); por eso el nodo lo establece
  con `"nat"` también allí.

Verificado en el código (Fase 4b, paso 4b.4, 0.74, 2026-12-21), en TS, Go y Rust 2 pruebas
más en cada uno:
- Un nodo con `"relay": {"use": [...]}` y un token en `held/` mantiene una reserva; un
  llamante marca únicamente la dirección del relay (con su propio token para el relay) y
  llama a `echo`; `admin.status` muestra el relay como reservado y su dirección en el
  record; `admin.peers` muestra la conexión aceptada con la dirección `relay` y la propia
  hacia el relay como `out`.
- Descomposición de direcciones de relay; sin `tcp` no se pueden marcar.
- `relay.use` en los vectores de `config.json` (válido, duplicado, forma errónea, demasiados,
  no es una lista). Encontrado: en JS, `saveHeld` no creaba la carpeta `held/` (Rust y Go ya
  lo hacían); igualado.

Verificado en el código (Fase 4b, paso 4b.3, 0.73, 2026-12-21), en TS, Go y Rust 2 pruebas
en cada uno:
- Un destino sin dirección propia mantiene una reserva en el relay; un llamante establece
  mediante `node.relay.connect` una conexión interior con su propio handshake y llama a
  `echo` con 40 KB (varios items); la conexión interior no tiene IP; el cierre ordenado
  funciona a través del relay.
- Sin reserva `503`, a sí mismo `400`, conn-id ajeno `404`, sin el derecho `403`;
  una segunda reserva termina la primera normalmente; sin `"serve": true` `404`.
- `relay` en los vectores de `config.json` (activado, tipo erróneo, clave desconocida).

Verificado en el código (Fase 4b, paso 4b.2, 0.72, 2026-12-21), en TS, Go y Rust 3 pruebas
más en cada uno:
- Tres ayudantes comprueban dos candidatos: uno (donde escucha la propia identidad) es
  alcanzable, el otro (puerto libre) no → `public`; solo un puerto libre →
  `private`; la misma dirección otra vez enseguida → `429` en todos, por tanto `unknown`;
  solo 2 ayudantes → `unknown` sin comprobación. El mismo ID de par cuenta como un solo
  ayudante (Go, TS).
- Loopback no es candidato; candidatos y nuevo record según E2 y E4 con direcciones
  fijas; `admin.status` muestra `reach` y `addresses`.

Verificado en el código (Fase 4b, paso 4b.1, 0.71, 2026-12-21), en TS, Go y Rust 3 pruebas
en cada uno:
- Un par admitido sin derecho a ningún método de aplicación llama a `node.nat.observed`
  y recibe `/ip4/127.0.0.1/tcp/<Port>`; con argumento `400`.
- `node.nat.dialback`: sin argumento y con `/dns/…` `400`, con IP ajena `403`;
  hacia un nodo con la identidad del llamante `true`, inmediatamente después `429`; otro
  llamante a la misma dirección (allí escucha otra identidad) `false`.
- `"nat": false` elimina ambos métodos (`404`); IPv4 en IPv6 pasa a ser `ip4`.
- `nat` en los vectores de `config.json` (activado, desactivado, tipo erróneo).

Verificado en el código (vitalidad, 0.70, 2026-12-21), en TS, Go y Rust 8 pruebas en cada uno:
- `$ping` responde `null`, con argumentos `400`.
- El par desaparece con una llamada abierta (proxy TCP que se lo traga todo sin cerrar):
  la llamada termina tras `pingAfter + pingTimeout` con `502`, la conexión queda cerrada.
  Sin ping, la misma llamada se queda colgada (contraprueba en Rust).
- Par vivo con una llamada que permanece inactiva 600 ms: salen pings, se responden, la
  conexión se mantiene. Conexión en reposo: ningún mensaje.
- El handler se cuelga: `504` tras la duración máxima, handler cancelado, hueco libre de
  nuevo; `timeoutS` de `$describe` prevalece sobre el valor predeterminado.
- El lector no concede créditos: un flujo sin `timeoutS` sobrevive a una pausa de 1,5 s con
  un valor predeterminado corto; con `timeoutS: 1` termina con `504`.
- Keepalive activado (Rust lo vuelve a leer del socket); `limits.handlerTimeoutS` en los
  vectores de `config.json`.

Verificado en el código (cierre ordenado, 0.69, 2026-12-21):
- En TS, Go y Rust: un `NOTIFY` justo antes del cierre ordenado llega, por TCP y por el
  transporte local (named pipe); con cierre brusco, la misma prueba falla. Por el pipe, el
  cierre tarda menos de un segundo (no hasta el plazo).
- `alligator node call` con notify sin el rodeo por `$describe`.

Verificado en el código (flujos en `node call`, 0.68, 2026-12-21):
- `alligator node call` contra dos nodos en ejecución (engine Node con un módulo de todos los
  tipos): source como líneas y bytes a un archivo, sink desde la entrada estándar y desde un
  archivo en trozos, duplex con respuestas y resultado, notify llega; combinaciones erróneas
  de `--in`/`--out`, archivo que falta; lo mismo distribuido con `--balance`.

Verificado en el código (ámbito por root, 0.96, 2026-12-22):
- Configuración: `vectors/config.json` con 85 casos (11 nuevos para `roots` con ámbito:
  texto, objeto sin `scope`, ambas listas, solo `groups`, listas vacías, `""` como prefijo
  con advertencia, ID duplicado en ambas formas, clave desconocida, nombre erróneo, 33
  prefijos, no es un objeto), forma validada igual en TS, Go y Rust.
- Authorizer: vectores de `js/examples/authorizer-vectors.ts --scopes`: método dentro y
  fuera del ámbito, `right_prefix("")` solo dentro del ámbito, grupo dentro y fuera, fact
  propio en el token sin efecto, listas vacías admitidas pero `403`, `admin.roots.add`
  prohibido pese a `right(…)`, `adminRemote` y prefijo, quitar el ámbito surte efecto de
  inmediato; mismos resultados en los tres lenguajes.
- API de administración en TS, Go y Rust a través de la red: añadir un root con ámbito,
  `admin.roots.info`, llamada fuera `403`, un root con ámbito no alcanza `admin.roots.scope`,
  quitar el ámbito, `add` sobre un root existente no cambia nada, `404`, `400` (nombre
  erróneo, clave desconocida), `node.json` escrito según BR1 y efectivo tras el reinicio.
- Comando: `node roots ls/add/scope` y `node check` (advertencia para `""`, el aviso solo
  cuenta roots sin ámbito) contra un nodo real (`cli/tests/cli.rs`). Aplicación: parte Rust
  contra un nodo real (`roots.info`, `roots.scope`), pruebas de UI para la columna, la
  edición y el aviso; la aplicación en ejecución no se ha comprobado a mano.
- Interop: servidores en TS, Go y Rust con un root asociado con ámbito como único root,
  ejemplo de 8.9 desde cada cliente: con todos los prefijos y el grupo permitido, sin `echo`
  falla `echo`, sin el grupo falla `contacts.put`, igual en los nueve pares
  (`interop/run.ts`); llamada distribuida `zone:ch` en los tres lenguajes: un root ajeno con
  ámbito `zone:us` no acredita `zone:ch`, con `zone:ch` sí (`interop/balance.ts`).
- Unificado con los roots con ámbito de 4c.2 (PLANUNG ZB1, 2026-12-22):
  `vectors/config.json` con 122 configuraciones (la forma `{"id", "groups"}` es un error),
  `vectors/authorizer.json` con las secuencias de `--groups`, `--scopes` y `--extend-scope`
  (un token con `allowed_group($g) <- group($g)` no alcanza ni `status` ni `admin.status`);
  API de administración «roots solo con derechos de grupo» en TS, Go y Rust
  (`{"prefixes": [], "groups": G}`: los derechos de grupo se aplican, los derechos directos y
  `admin.*` no, `admin.roots.add` sin ámbito lo deja como está); root de invitaciones y
  dispositivos propios con este ámbito (pruebas de los dispositivos en los tres lenguajes,
  `interop/invite.ts`, `interop/devices.ts`).

Verificado en el código (Fase 4e, paso 4e.6 grupos y zonas, 0.95, 2026-12-22):
- Selección: `vectors/balance.json` con 24 casos de selección y 35 de lectura para `groups`
  (forma simple y forma «y», valor predeterminado, motivo `groups`), igual en TS, Go y Rust.
- Acreditación: `tokenGroups` y `peerGroups` con caché, vectores de
  `js/examples/authorizer-vectors.ts --groups` (caducado, restringido, solo en el bloque de
  atenuación, root ajeno, `trustGroupsFrom`, revocación).
- Contra nodos reales en los tres lenguajes: `must` `zone:ch` selecciona únicamente
  proveedores con un token adecuado de uno de sus propios roots, tampoco otros tras `429` o
  una pausa; el valor predeterminado no se puede eludir; `$describe` sin token, root ajeno o
  autofirmado, conexión sin `access` → no seleccionado; token efectivo tras
  `admin.tokens.put` en una conexión abierta, `admin.status.groups`; vectores de
  configuración para `trustGroupsFrom`.
- Comando: `--group`, `--root`, `--trust-groups-from`, columna `groups`, avisos
  (`cli/tests/cli.rs`); interop `interop/balance.ts` «Zones (4e.6)»: llamantes en TS, Go y
  Rust reciben respuestas únicamente de los proveedores `zone:ch`.
- Aplicación: parte Rust contra dos nodos reales (candidatos con zonas, una llamada
  distribuida con `zone:ch` alcanza solo al adecuado, sin root `503`), pruebas de UI para
  campos y visualización. La interfaz en la aplicación en ejecución no se ha comprobado a mano.
- Hallazgos: un responder no presentaba sus tokens en el HELLO_R (ahora 8.7); la primera
  llamada distribuida llegaba antes que los tokens del otro lado (el distribuidor ahora los
  espera).

Verificado en el código (Fase 4e, paso 4e.5 aplicación, 0.67, 2026-12-21):
- Parte Rust de la aplicación contra dos nodos con `"load": true`: clasificación con carga y
  handle, un requisito que ninguno cumple (ambos `must`), JSON erróneo, por turnos con el
  nodo que responde, `503` sin proveedor adecuado. `onChoose` en las pruebas de las tres
  bibliotecas.
- Interfaz: utilización, niveles, cuello de botella y requisito probados como funciones
  puras; en la aplicación real, dos nodos conectados, candidatos con barras, llamada
  distribuida, nodo omitido según el requisito, utilización en las tarjetas de nodo.

Verificado en el código (Fase 4e, paso 4e.4 comando e interop, 0.66, 2026-12-21):
- `interop/balance.ts` (también al final de `interop/run.ts`): un llamante en TS, otro en Go
  y otro en Rust distribuyen cada uno 9 llamadas por turnos entre proveedores en los tres
  lenguajes (con `node.load.watch`), uno que responde con `429` y uno sin dirección
  alcanzable. Los tres emiten la misma línea: 9 respuestas de ts, go y rust, el proveedor
  sobrecargado `avoid`, el caído `paused`.
- `alligator node call --balance` contra dos nodos en ejecución (engine Node con módulo):
  alternando por turnos, con `--mode key` siempre el mismo nodo, `--candidates` con carga
  (`open/64`), `--mode` erróneo con mensaje, un nodo detenido se notifica y se omite.

Verificado en el código (Fase 4e, paso 4e.3 llamadas distribuidas, 0.65, 2026-12-21):
- `balancedCall`, `balancedSource`, `balancedSink`, `balancedDuplex` y `balancedNotify`
  en TS, Go y Rust contra nodos reales: por turnos se llega a todos los proveedores; la carga
  procede de `node.load.watch` (con `hw`), un nodo sin `"load": true` se queda sin carga; un
  `must` imposible de cumplir y un método desconocido devuelven `503`; la misma clave acaba
  en el mismo proveedor. Un `429` continúa en el otro proveedor y el primero se evita durante
  5 s; un `500` no se reintenta sin `idempotent`, tras 3 errores el proveedor queda en pausa,
  con `idempotent` continúa en otro sitio. `only` con una lista selecciona únicamente estos y
  establece la conexión una sola vez. Un flujo que termina con `429` antes del primer item
  continúa en el otro proveedor.

Verificado en el código (Fase 4e, paso 4e.2 informes de carga, 0.64, 2026-12-21):
- `node.load.get` y `node.load.watch` en TS, Go y Rust con `alligator run` o `runNode`,
  únicamente con `"load": true`: `max` de `limits.inboundCalls`, `hw` de `node.json`, `net`
  en pasos del 10 % de `hw.net.up`, sin valores de GPU; los derechos solo para `admin.*` dan
  `403`, un derecho propio para `node.load.get` basta para ello, pero no para
  `node.load.watch`; un segundo `node.load.watch` en la misma conexión `429`; sin `load`
  `404`. La medición del ancho de banda con un reloj fijado (700 KB/s libres tras 300 KB en
  1 s a 1000 KB/s) y la regla de «apreciable», iguales en los tres lenguajes. CPU y RAM
  medidas en Windows y Linux, en los demás casos se omiten. Los métodos propios que empiezan
  por `admin.` o `node.` se rechazan al arrancar.
- `node.json` con `load` y `hw`: 8 casos nuevos en `vectors/config.json`; `load` sin
  `ram` ni `net` en `vectors/balance.json`.

Verificado en el código (Fase 4e, paso 4e.1 selección, 0.63, 2026-12-21):
- La selección como funciones puras en TS, Go y Rust (`balance.ts`, `balance.go`,
  `balance.rs`), idéntica según `vectors/balance.json`: 15 casos de selección (filtro por
  `must`, niveles, `cost`, sorteo con números aleatorios fijos, fijo según la clave, por
  turnos, GPU sin equipamiento, informe obsoleto, duración medida, claves de versiones
  posteriores), 19 casos de lectura (`load` sin `cpu`, puntos que no son una potencia de dos
  por 25, forma de 0.8, campos desconocidos), 5 secuencias para caídas (pausa, llamada de
  prueba, `429`), 36 respuestas sobre el reintento y la media móvil.

Verificado en el código (paso 5.7, adenda 0.62, 2026-12-21):
- `union` y `media` iguales en TS, Go y Rust; `vectors/schema.json` con 6 casos nuevos
  y 10 schemas nuevos (una forma coincide, ninguna forma coincide, union en una tupla, union
  con `enum`, `media` en `bytes`, en `str`, tipo de medio erróneo, lista vacía, union sin
  formas).
- Aplicación: formularios construidos recursivamente a partir del schema (entradas, campos
  opcionales, forma de una union, bytes de archivos solo en los formatos de `media`,
  comprobación de los primeros bytes, también para archivos como flujo mediante `file_head`
  en la parte Rust); secretos ocultos, ajuste «Ocultar ID» (IDs verdecken). Demostrado con un
  nodo en TS con métodos de ejemplo: perfil con campos opcionales, un ZIP a un método para
  imágenes rechazado, 200 KB subidos como PNG en trozos.
- Aplicación: zona central por cada área de trabajo (red: nodo seleccionado con mosaicos e
  historial en vivo, debajo el método seleccionado; operación: `node.json`; firma: emitir un
  token; acceso: estado), iconos en la barra de las áreas de trabajo; vista general con una
  tarjeta por nodo (conexiones, llamadas abiertas de `admin.peers`, tiempo de actividad,
  perfil, curva en vivo), los últimos eventos de `admin.log`, tokens próximos a caducar,
  roots desbloqueados con cuenta atrás y la última línea de salida de los nodos arrancados.

Verificado en el código (Fase 5, paso 5.7 interfaz, 0.61, 2026-12-21):
- Aplicación: vista general como página de inicio (cifras clave, advertencias, nodos con
  curva en vivo, grafo de red), barra de estado, paleta de comandos (Ctrl+K), historial de
  mensajes, asistente «Primera red» (Erstes Netz), formularios a partir de `$describe`,
  archivos a través de flujos (11), panel «Emitidos» (Ausgestellt) (línea de tiempo, matriz
  de derechos), iconos y apodos de los pares, filtro por tipo en el registro.
- Parte Rust de la aplicación, prueba `files_over_streams`: 100 000 bytes como tipo 1 en
  cuatro trozos (resultado 100 000), el mismo archivo como tipo 3 de ida y vuelta a un archivo
  (igual), items en lugar de un archivo, tipo 2 con 5 500 bytes a un archivo, archivo de
  entrada que falta como error sin llamada; guardar y cargar bytes, por encima de 60 KB
  `fileTooBig`.
- Aceptación de la aplicación ampliada: subir y descargar un archivo a través de un nodo en
  TS, vista general (un punto por nodo, conexiones, barra de estado) y el token revocado en
  la línea de tiempo, en cada perfil.

Verificado en el código (Fase 5, paso 5.6 aceptación, 0.60, 2026-12-21):
- Aceptación en la aplicación real (`npm run acceptance` en `ui/`: la aplicación con un
  puerto DevTools en 127.0.0.1, clics y entradas como una persona), en cada perfil `pq` y
  `classic` en una carpeta nueva, 50 pasos, superada: archivo de root creado; tres nodos (TS
  con módulo propio, Go, Rust) creados en la aplicación, `"mdns": false` puesto en el editor,
  arrancados y conectados localmente; roots leídos y `limits.admissionS` modificado; tickets
  creados; un token para la aplicación (`admin.` y `hello`) emitido. A través de la red sin
  token, tras unos 10 s «no admitido» (nicht zugelassen), con token `admin.status` y `hello`
  permitidos, `admin.roots.ls` `403` (protección contra la toma de control, 11.1). Token
  revocado en la aplicación, la revocación entregada localmente a cada nodo; después, a
  través de las conexiones abiertas, cada llamada `403` (8.10). Llamadas a través de la red
  en unos 110 ms.
- Hallazgos (PLANUNG 62): el ID de par propio no era visible (AP1), «502» en lugar de «no
  admitido» (nicht zugelassen) (AP2, ahora 11), ninguna confirmación tras conectar (AP3), 403
  como mensaje de error en lugar de en el panel (AP4), los mensajes tapaban botones (AP5),
  ruta recordada de un `node.json` borrado (AP7); todos resueltos en la aplicación, AP5 solo
  mitigado. Además, a petición, ID, frases de contraseña y tokens con ojo y copiar (AP8).

Verificado en el código (Fase 5, paso 5.5, 0.59, 2026-12-21):
- Instalador: NSIS mediante el bundler de Tauri (`npm run bundle` en `ui/`), para el usuario
  actual sin derechos de administrador, en alemán e inglés, con `alligator` junto a la
  aplicación; unos 7 MB. Instalado en silencio (`/S`), la aplicación instalada arrancada,
  desinstalada limpiamente (no queda ninguna carpeta, ninguna entrada en «Apps», ningún valor
  de inicio automático ni menú Inicio).
- Actualización ejecutada de verdad: 0.1.1 firmada con un root de publicación en el perfil
  `pq` (`alligator release sign`, 3,7 KB), dirección y ancla de confianza configuradas en la
  0.1.0 instalada, «Buscar actualizaciones» (Nach Updates suchen) encontró 0.1.1 con texto y
  tamaño; «Instalar y reiniciar» (Installieren und neu starten) descargó, comprobó el tamaño
  y el SHA-256, arrancó el instalador con `/P /UPDATE /R`; después se ejecutaba 0.1.1 con la
  misma configuración y no encontró ninguna versión más nueva.
- Rechazado en la prueba: root erróneo, clave pq ausente o errónea, un byte invertido, una
  revocación como actualización y una actualización como revocación, versión no superior,
  `1.2` y ceros iniciales, objetivo ausente, tamaño erróneo, hash erróneo con el mismo
  tamaño.
- Inicio automático: el interruptor establece y elimina el valor en
  `…\CurrentVersion\Run`; arrancada con `--autostart`, la ventana permanece oculta y se
  ejecuta el nodo con «Iniciar con la aplicación» (Mit der App starten).
- Job object: `alligator run` con el engine Node.js terminado a la fuerza: el engine termina
  con él (antes seguía ejecutándose; la prueba fallaba sin job object).
- Pruebas: Rust 188, clippy sin hallazgos; servicios de la aplicación 25; interop admin 63
  comprobaciones y aceptación 3b 81.

Verificado en el código (Fase 5, paso 5.4, 0.58, 2026-12-21):
- Nodos desde la aplicación: Rust en el proceso de la aplicación (`run_node`), Node.js y Go
  como procesos hijos sin ventana de consola con la misma línea de arranque que
  `alligator run` (11); estados arrancando, en ejecución, detenido, finalizado (con código de
  salida) y error; stdout y stderr del engine como salida (como máximo 1000 líneas por nodo).
  Compartido como novedad en la biblioteca: `engine.rs` (leer la línea de arranque, encontrar
  `@alligator/core`), `node_init_json` y `node_config_schema`; `alligator run` y
  `alligator node init` también los usan.
- Comprobado en la aplicación: nodo nuevo (`node.seed`, `node.json`, `access.datalog`) en
  127.0.0.1 con puerto 0; `"mdns": "nein"` subrayado en el editor (schema) y señalado por la
  comprobación, guardado rechazado; guardado una vez corregido; arrancado con Rust, conectado
  a través del transporte local (17 métodos), detenido; Node.js sin un `@alligator/core`
  accesible rechazado con un mensaje claro, arrancado con el programa indicado. Cerrar la
  ventana con un nodo en ejecución solo la oculta; el nodo siguió ejecutándose.
- En la prueba de la parte Rust, los tres engines contra nodos reales, además de un proceso
  hijo que termina con el código 4, un engine que termina con el código 3 sin línea de
  arranque y todos los códigos de error de las entradas.
- Pendiente: en Windows, los procesos hijos no están sujetos a un job object; si la
  aplicación se bloquea, siguen ejecutándose (paso 5.5, resuelto allí).
- Pruebas: Rust 180, clippy sin hallazgos; servicios de la aplicación 25; interop admin 63
  comprobaciones y aceptación 3b 81.

Verificado en el código (Fase 5, paso 5.3, 0.57, 2026-12-21):
- Firma en la aplicación: crear y desbloquear el archivo de root, emitir, verificar
  (Datalog en el editor, sello ML-DSA), atenuar y revocar tokens, tickets a partir de
  `node.json` con código QR como SVG. Todo en la parte Rust de la aplicación con las mismas
  funciones de biblioteca que `alligator root|token|ticket` y los mismos archivos (`.root`,
  `.root.id`, `.root.revocations`, `revocation-<seq>.rev`); compartido como novedad en la
  biblioteca: `revoke_logged`, `qr_svg`, `multiaddr_unspecified`.
- La frase de contraseña pasa una sola vez a la parte Rust y se vacía enseguida en el
  formulario; un root desbloqueado se bloquea tras 15 minutos sin uso y desaparece tras un
  reinicio de la aplicación. Argon2id y ML-DSA se ejecutan fuera del hilo de la UI.
- Contra un nodo real: frase de contraseña errónea rechazada, token emitido para el nodo y
  entregado a este (`node tokens ls` lo muestra), verificado (sello válido), revocado,
  revocación entregada al nodo (después está en `revocations/`); ticket con y sin la clave
  estática ML-KEM (QR versión 6 y 31 respectivamente, con la indicación «grande» (groß)).
- Monaco solo con editor y JSON (un fragmento de unos 3,5 MB, cargado solo al abrirlo);
  Datalog con resaltado de sintaxis propio; los argumentos en el panel de métodos también en
  el editor.
- Hallazgo 1: un root pq que un nodo solo conocía por el ID de root no pasó a ser verificable
  mediante `admin.roots.add` con `root-pq-key` hasta un reinicio; hasta entonces las
  revocaciones se rechazaban con `root`. Corregido en Rust, Go y TS (11.4), con pruebas.
- Hallazgo 2: `ticket create` tomaba `/ip4/127.0.0.1/tcp/0` de `listen`; el puerto 0 se
  considera ahora, igual que `0.0.0.0`, inutilizable (11).
- La aplicación arranca ahora en modo claro; el modo oscuro sigue pudiendo activarse, una
  elección guardada se respeta.
- Pruebas: Rust 179, clippy sin hallazgos; Go y TS 165 en verde; servicios de la aplicación
  23; interop admin 63 comprobaciones y aceptación 3b 81.

Verificado en el código (Fase 5, paso 5.2, 0.56, 2026-12-21):
- Vistas en vivo de la aplicación: `admin.peers` y `admin.log` con `live` como flujos. La
  parte Rust lee cada flujo en una tarea propia y envía los eventos `{"item"}`,
  `{"end"}` o `{"error"}` como texto JSON a través de un canal de Tauri; cerrar la vista
  cancela el flujo (ERROR 499 en el nodo), desconectar termina todos los flujos de la
  conexión.
- Contra un nodo real: una segunda conexión de `alligator node peers --live` apareció en la
  vista Peers y desapareció al terminar; un token de un root ajeno a través de la red
  apareció de inmediato en el registro (`token … root`, `rejected … admission`).
- Área de trabajo «Acceso» (Zugang) con roots, grupos, tokens, revocaciones, configuración y
  protección de datos. Los ID de root, tokens, archivos de revocación e ID de par los lee la
  parte Rust (comando `admin`), la interfaz solo pasa textos y rutas. Un root y un grupo
  establecidos mediante la aplicación los muestra enseguida `alligator node roots|groups ls`.
- En el panel de métodos se pueden iniciar y detener flujos source (kind 2).
- Pruebas: Rust de la aplicación 4 (flujos en vivo/fin/error/cancelación, todas las acciones
  de administración), servicios de la aplicación 20 sin navegador.

Verificado en el código (Fase 5, paso 5.1, 0.55, 2026-12-21):
- Aplicación de escritorio `alligator-ui` (Tauri 2, React 19, Fluent UI v9) en `ui/`: shell,
  servicios y extensiones en un shell con docks; tema verde, modo oscuro predeterminado, con
  posibilidad de cambiar a claro; textos en alemán e inglés.
- Contra un nodo Rust real a través del transporte local: conectar, `admin.status`,
  17 métodos de `$describe` con tipo y schema, llamada con argumentos JSON; el orden de las
  claves se conserva porque los comandos de Tauri devuelven texto JSON. Las claves y los
  seeds permanecen en la parte Rust (identidad propia `identity.seed` en la carpeta de datos
  de la aplicación).
- Nuevo módulo de biblioteca `admin_client` (destino, conexión con reintento, JSON ⇄ CBOR,
  `describe_methods`), usado por `alligator node …` y la aplicación; `alligator ui`.
- Pruebas: Rust 175 (de ellas `admin_client` 3, aplicación 3, comando 12 y 12), clippy sin
  hallazgos; Go y TS 165 en verde; servicios de la aplicación 14 pruebas sin navegador
  (`node --test`).
- Hallazgo: Tauri añade un nonce a `style-src`, con lo que `'unsafe-inline'` deja de aplicarse
  y faltan los estilos de Fluent; por eso `dangerousDisableAssetCspModification:
  ["style-src"]` (los scripts siguen con nonce o `'self'`).

Verificado en el código (carpetas reorganizadas, 0.54, 2026-12-21):
- Sin `core/`: `spec/`, `js/`, `go/`, `rust/`, `cli/`, `interop/`, `examples/`, todo con
  `git mv`; workspace de Rust en la carpeta raíz (biblioteca y comando como crates propios).
- Tras la reorganización: Rust 168 (biblioteca y `cli/`), clippy sin hallazgos; Go (gofmt,
  vet, pruebas) y TS 165 en verde; interop completo en verde (18 combinaciones, aceptaciones
  3 y 3b, `$lookup`, pkarr 24, mDNS 24, admin 63 comprobaciones).

Verificado en el código (`alligator` en Rust, 2026-12-21):
- El programa `alligator` está en Rust (`rust/src/bin/alligator/`) y sustituye a la versión
  TS; los textos (alemán e inglés), las opciones y los formatos de archivo son iguales.
  Contrapruebas: TS descifra archivos de root de Rust y viceversa (mismo ID de root), lee
  tokens, sellos y atenuaciones de Rust, verifica revocaciones de Rust y añade a la lista de
  estas; los textos Datalog de derechos y atenuaciones son iguales carácter por carácter
  (`vectors/rootfile.json`). El código QR es igual módulo por módulo que en TS, incluidas la
  máscara y la salida en terminal (`vectors/qr.json`, 10 casos hasta la versión 40).
- `alligator run --engine rust|node|go`: Rust en el proceso (`run_node`), Node.js con
  módulos TS mediante `@alligator/core/bin/node`, Go mediante `alligator-node` (`RunNode`);
  los tres probados con `node status`, `node methods`, `node call` (error de schema → 400).
- Pruebas: Rust 168 (de ellas comando 11 y 12 pruebas unitarias), Go (con `RunNode`), TS 165;
  entre lenguajes `interop/admin.ts`: `alligator node …` contra nodos en TS, Go y
  Rust (63 comprobaciones, 14 líneas iguales) y aceptación 3b (81 comprobaciones, 37 líneas
  iguales); interop completo en verde.
- Hallazgos: `parse_date_ms` aceptaba zonas como `+1:00` (corregido); los objetos JSON de la
  salida conservan su orden como en TS (`node methods --schema`, `config get`);
  sin `"mdns": false`, una configuración de `node init` arranca mDNS por multicast (valor
  predeterminado según 11.4), por lo que las pruebas lo desactivan.

Verificado en el código (comando `alligator`, 2026-12-21):
- `alligator-admin` se llama ahora `alligator` (paquete y programa), con el comando nuevo
  `alligator run [node.json] [--module datei.ts]…`: nodo a partir de `node.json` mediante
  `runNode` (TS) con la API de administración en todas las direcciones `listen`, transporte
  local, mDNS y pkarr según la configuración, además de los métodos de los módulos. Salida:
  ID de par, direcciones, ruta local, descubrimiento; los errores en los handlers van a
  stderr; Ctrl+C o SIGTERM cierran las conexiones y los listeners.
- Probado dentro del proceso (módulo con schema, `node status|methods|call` contra el nodo,
  argumento erróneo → 400, módulo sin `methods` → error) y como programa independiente.
- Hallazgo: `runNode.close()` tuvo que cerrar él mismo las conexiones abiertas; si no,
  `server.close()` espera a que terminen.

Verificado en el código (verificar salidas, 2026-12-21):
- Vectores comunes `vectors/output.json` (13 casos: resultado erróneo, campo en el resultado,
  campo desconocido, `null` en lugar de un número, `enum`, primer item y posterior, ruta en
  el item, items correctos y resultado erróneo, `sink`, sin schemas) en los tres lenguajes,
  cada uno a través de una conexión real: el llamado verifica (el llamante sin `validate` ve
  los items anteriores al error y después `ERROR 500` sin texto, el hook ve el lugar) y el
  llamante verifica (llamado sin verificación, mismo número de items, mensaje local).
- API: TS `checkOutput: false` en la configuración, `{ validate: true }` en `call`,
  `source`, `sink`, `duplex`, errores con código `schema`; Go `RPCConfig.SkipOutputCheck`,
  `WithValidate(ctx)`, error `*SchemaError`; Rust `RpcConfig.check_output`,
  `CallOptions { validate }` con `call_with`, `source_with`, `sink_with`, `duplex_with`,
  error `CallError` con el código únicamente local `CODE_SCHEMA` (600, nunca se envía, 6.4).
- Los métodos de administración de los tres lenguajes cumplen sus propios schemas (todas las
  pruebas con la verificación activada en verde). `alligator-admin node methods --schema`
  muestra `args`, `input`, `item` y `result`.
- Hallazgo: `$describe` se almacena en caché por conexión, no por hash del manifiesto:
  el hash cubre solo nombres y tipos, no las descripciones.
- Nuevo en TS, `runNode(path, { methods })`: un nodo a partir de `node.json` con métodos
  propios, API de administración, todas las direcciones `listen`, transporte local, mDNS y
  pkarr (base para `alligator run`).
- Todas las pruebas en verde (Go, TS 165, Rust 134, admin 17, todas con la verificación de
  las salidas activada); interop completo sigue en verde sin cambios.
- Hallazgo: `alligator-admin node methods` buscaba `$describe` en el manifiesto, donde no
  figuran los métodos del protocolo (7.1); ahora mediante la llamada directa.

Verificado en el código (admin en alemán e inglés, 2026-12-21):
- `alligator-admin` emite todo lo destinado a personas mediante un catálogo (unos 90
  mensajes, cada uno en alemán e inglés con los mismos marcadores de posición, comprobado en
  la prueba). El idioma se toma de `--lang`, `ALLIGATOR_LANG`, `LC_ALL`, `LC_MESSAGES`,
  `LANG`, `LANGUAGE` (sin `C` ni `POSIX`) y, si no, del idioma del sistema; `de…` significa
  alemán, todo lo demás inglés. Los errores llevan una clave y solo se traducen al emitirlos.
- Ya no hay argumentos en alemán: `token revoke --until` (antes `--bis`), tipo de destino
  `network` en `admin.target.json`, campo `until` de las revocaciones en los tres lenguajes y
  en los vectores. El admin rechaza ahora las opciones desconocidas (antes las ignoraba sin
  avisar).
- Nuevo `node methods`: funciones y flujos del nodo con tipo y descripción a partir de
  `$manifest` y `$describe` (7). Si una llamada está permitida lo sigue decidiendo el nodo
  en el momento de la llamada.

Verificado en el código (cambio de nombre e inglés, 2026-12-21):
- Carpeta `core/` en lugar de `wire/`; módulo y paquete Go `alligator`, crate Rust
  `alligator`, paquete JS `@alligator/core`; `alligator-admin` incorpora `@alligator/core`.
- Todas las cadenas del protocolo `alligator/2 …` (prologue, `net`, `addr`, `revoke`, `seal`,
  `mldsa`, `mlkem`, `pq`); todos los vectores regenerados e iguales en los tres lenguajes.
- Claves de `admin.status`, `admin.peers`, `admin.privacy.*` y nombres de argumentos en
  `$describe` en inglés (anexo C); dirección `in`/`out`, dirección local `local`.
- Comentarios, identificadores, nombres de pruebas, textos de error y descripciones de
  vectores en inglés; las salidas de `alligator-admin` siguen por ahora en alemán (siguiente
  paso: alemán e inglés según el idioma del sistema).
- Todas las pruebas en verde (Go, TS 162, Rust 132, admin 13 con aceptación en los tres
  lenguajes); interop completo con mensajes en inglés («all 18 combinations passed», «Phase 3
  acceptance passed», `$lookup`, pkarr y mDNS 24 comprobaciones cada uno); los textos de
  error que se comparan (errores de admin, `$describe`) son iguales en los tres lenguajes.
- Hallazgo: las pruebas esperaban las claves de `admin.status` y `privacy-export` en el orden
  de clasificación de los nombres alemanes; con los ingleses, el orden cambia.

Verificado en el código (pkarr, 2026-12-21):
- z-base32, nombre, clave `k`, forma BEP44, carga útil y lectura en los tres lenguajes
  con `vectors/pkarr.json` (4 cargas útiles idénticas byte a byte, también pq y TXT en dos
  partes; 22 casos de apertura con los siete errores).
- Interop con un relay de prueba en 127.0.0.1 (sin relays públicos, sin DHT):
  cada servidor publica, cada cliente lo encuentra y llama a `echo` (18 combinaciones); por
  cada servidor, una vez sin `--dial-loopback` (loopback descartado) y con un `appKey`
  erróneo (`decrypt`).
- Relay: carga útil más antigua 409, firma ajena 400, la misma otra vez 204.
- Clave `pkarr` en `node.json` con el nuevo código `conflict` (`vectors/config.json`
  ahora 46 casos).

Verificado en el código (mDNS, 2026-12-21):
- ID oculto, consulta, respuesta y lectura en los tres lenguajes con `vectors/mdns.json`
  (3 claves de red, 7 ID, 13 respuestas, 8 resultados también con una respuesta ajena y
  comprimida, 13 mensajes no válidos); respuestas idénticas byte a byte.
- Interop en Windows por unicast en loopback (sin multicast, sin solicitud del firewall):
  18 combinaciones, por cada servidor una vez con un `appKey` erróneo sin respuesta.
- Multicast real en Kubernetes (`interop/k8s-mdns.ts`): los tres pares en un pod en
  `224.0.0.251:5353` (puerto compartido con `SO_REUSEADDR`), cada uno encuentra a cada uno a
  través de la IP del pod, ambos perfiles.
- Reloj del buscador atrasado un día: encontrado mediante los días vecinos.
- Clave `mdns` en `node.json` (`vectors/config.json` ahora 40 casos).
- **Hallazgo en el interop**: la prueba de los nodos a partir de `node.json` fallaba en el
  perfil `pq` según la posición de la ventana de un segundo: los clientes llegaban más
  rápido de lo que permite `handshakeRate` (10 por segundo e IP, 9.2), auditoría
  `rejected:rate`. El nodo se comportaba correctamente; la prueba pone ahora el límite alto.

Verificado en el código (`$lookup`, 2026-12-21):
- Record propio, `$lookup` y rangos de direcciones en los tres lenguajes con
  `vectors/lookup.json` (34 direcciones, 6 pasos del record propio con el reloj atrasado y
  cambio de dirección, record idéntico byte a byte). `announce` en `node.json` (11.4,
  `vectors/config.json` ahora 39 casos).
- Interop «A encuentra a C a través de B»: C se anuncia ante B, A pregunta a B; B obtiene el
  record de C a través de la conexión de C (un salto). 18 combinaciones (ambos perfiles,
  todos los pares B, C), A marca la dirección y llama a `echo`; sin `--dial-loopback` la
  dirección de loopback se descarta.
- **Hallazgo**: al principio el salto se quedaba colgado hasta el plazo: B es el responder
  en la conexión de C y solo puede enviar una vez que C ha enviado algo (4). Ahora B toma
  únicamente conexiones en las que puede enviar (7.1).
- Los pares de prueba aceptan también multiaddrs en `--connect`, al igual que
  `alligator-admin` en `--addr` (varias separadas por comas, Happy Eyeballs).
- Las direcciones reales detrás de NAT llegan con la Fase 4b (Kubernetes).

Verificado en el código (configuración, auditoría, revocaciones, schemas, 2026-12-21):
- `local` en `node.json` (11.4) en los tres lenguajes y en el admin: ruta relativa a
  `node.json`, en Windows solo named pipes, `false` lo desactiva
  (`vectors/config.json`, 34 casos).
- Registro de auditoría: un temporizador (cada hora, no mantiene vivo el proceso) limpia si
  la última limpieza fue hace 24 h; los archivos diarios con un final dañado se recortan, los
  completamente ilegibles se borran (14.3, 11.4). Probado con temporizadores simulados (JS) y
  archivos dañados en los tres lenguajes.
- Revocaciones: `seq` sin huecos por root, consultadas a partir de ahí; vectores
  `revocation.json` con pasos `gapless`. Las entradas borradas después de `until` desaparecen
  también del authorizer (8.8).
- Schemas: verificación de los propios schemas (`wellformed`, 24 casos) y de las
  descripciones (`describes`, 4 casos) en `vectors/schema.json`; las 15 descripciones de la
  API de administración son válidas. Un servicio con un schema defectuoso no se puede crear;
  los items se verifican contra `input`, la primera infracción devuelve `400 input…` (probado
  en los tres lenguajes).
- JS: `connectAddrs` cancela ahora los demás intentos inmediatamente después de haber un
  ganador (antes seguían hasta el plazo del handshake) y acepta un `AbortSignal`; igualmente
  `connectHello`.
- Interop completo en verde después (todas las combinaciones, ambos perfiles).

Verificado en el código (ML-DSA-65 en Rust, 2026-12-21):
- Rust verifica sellos (8.11) y revocaciones en el perfil `pq` (`COSE_Sign` con Ed25519 y
  ML-DSA-65, header `{1: -49}`) con el crate `ml-dsa` 0.1.3; el root propio es híbrido en el
  perfil `pq`. El sello determinista a partir del seed es byte por byte igual que en JS
  (`sealToken(…, { deterministic: true })`). Todas las secuencias pq de `authorizer.json` y
  todas las entradas pq de `revocation.json` se cumplen ahora también en Rust.
- `authorizer.json` tiene una secuencia pq nueva: claves de otro root (`seal`) y una copia
  atenuada con el sello del original (`ok`). Regenerado con
  `node examples/authorizer-vectors.ts … --extend` (solo se ha añadido al final).
- El almacén de revocaciones toma del authorizer la clave ML-DSA de un root en cuanto este
  la conoce a partir de un token válido (antes de cada consulta, los tres lenguajes). Antes,
  un nodo con un root pq de `roots` (sin archivo `.pq`) no podía aceptar ninguna revocación
  pq.
- Los pares de prueba aceptan en `--token` también la forma de texto `alt1…`. El interop
  verifica ahora el acceso, la revocación, el registro de auditoría y las aceptaciones de las
  Fases 3 y 3b en ambos perfiles (9 combinaciones cada uno, todas en verde).
- **Encontrado**: si al arrancar faltaba la clave ML-DSA de un root pq, el almacén descartaba
  las revocaciones pq guardadas, pero conservaba `maxSeq` del archivo. El nodo nunca volvía a
  obtenerlas, y los tokens revocados volvían a ser válidos tras el reinicio. Ahora el nodo
  lee `roots/<root-id>.pq` antes que `revocations/`, las entradas sin verificar esperan y las
  claves aprendidas se guardan (11.4). Sin clave, los tres responden ahora `root` en lugar de
  `invalid`, como exige 11.4.
- **Encontrado**: en el perfil `pq`, una conexión en caliente con token costaba en el primer
  contacto 34 bytes más en lugar de 17: las `token-ref` figuraban también en el HELLO de la
  conexión de obtención, que no transporta frames. Ahora allí se omiten (4.1, DEBERÍA).
- **Encontrado**: al aprender la clave, el nodo Rust tomaba los bloqueos del authorizer y del
  almacén de revocaciones en orden inverso al de la consulta de las revocaciones. Tras el
  primer token en el perfil `pq` se quedaba colgado. Ahora en todas partes primero el
  almacén y después el authorizer.
- `metadata` en `node.json` (11.4) en los tres lenguajes: se verifica como los límites
  (número entero 0–2, `vectors/config.json`), en `admin.config.get` y `.set` y en el schema
  de `admin.config.set`. Un nodo a partir del archivo ofrece el nivel en el HELLO; el nivel 2
  lo rechaza al arrancar mientras no esté implementado (Fase 2b).

Verificado en el código (puntos abiertos, 2026-12-21):
- Forma de texto del token (11.2): `tokens.json` tiene `token_text` (4 textos válidos, 8 no
  válidos: bits de relleno distintos de cero, padding, prefijo de un ticket, espacios en el
  interior); Go compara ahora la recodificación, como en el ID de par y el ticket.
- `js/examples/revocation-vectors.ts` firma ML-DSA de forma determinista
  (`signRevocation(…, { deterministic: true })`); `revocation.json` es reproducible
  (las entradas en el perfil `pq` cambiaron una vez con ello).
- Los CALL esperan a los tokens del HELLO (8.7), en las tres implementaciones;
  antes, una llamada bajo carga recibía ocasionalmente `403`.
- Datalog: si la evaluación termina por el tiempo, se repite una vez (9.2), en las tres
  implementaciones (JS `run_limit`/`timeout`, Go `ErrWorldRunLimitTimeout`, Rust
  `RunLimit::Timeout`). Una prueba con un plazo de 300 ms se ha fijado en 1 s. Después, la
  suite TS estuvo en verde 8 de 8 veces.

Verificado en el código (paso 4.4, 2026-12-21):
- Tickets (2) en las tres implementaciones contra `vectors/ticket.json` (de Go):
  7 válidos (classic y pq, con y sin `static-ek`, 16 direcciones, relay, dirección local)
  generados de forma idéntica byte a byte, 3 alias (mayúsculas, mezcla, espacios en blanco
  exteriores), 27 no válidos.
- `alligator-admin ticket create [node.json] [--addr …] [--static-ek] [--qr]` y
  `ticket show <ticket|datei> [--qr]`; sin `--addr`, las direcciones listen excepto
  `0.0.0.0`/`::`. Codificador QR sin biblioteca (`admin/src/qr.ts`), verificado contra valores
  de ISO/IEC 18004 y con un descodificador independiente en la prueba.

Verificado en el código (regla de Ed25519 de 1, 2026-12-21):
- Los ID de par y de root con componente de torsión se rechazan en las tres
  implementaciones (`[L]A = O`; Go mediante `[L−1]A + A`, Rust `is_torsion_free`, JS
  `isTorsionFree`). `vectors/identity.json`: B + T para T de orden 2, 4 y 8.
- JS verifica Ed25519 para records y revocaciones con `verifyEd25519`, que calcula él mismo
  la ecuación sin cofactor como Go: `s < L`, `encode([s]B − [k]A)` idéntico byte a byte a R
  (corregido en 0.42; al principio noble con `zip215: false` y R sin componente de torsión,
  lo que costaba una segunda verificación cara). JS recuerda las claves verificadas (4096),
  pues `isTorsionFree` cuesta en noble unos 2,3 ms. Nuevos casos no válidos que solo son
  válidos con cofactor: en `address-record.json` R con componente de torsión e ID de par con
  componente de torsión, en `revocation.json` R con componente de torsión.
- El corpus de fuzzing de Go contenía un HELLO con un punto de curva aleatorio como
  clave (componente de torsión); ahora no es válido en los tres lenguajes, la expectativa en
  `fuzz-corpus.json` se ha regenerado (solo ha cambiado esta entrada).
- `js/examples/revocation-vectors.ts` no genera de forma reproducible los casos en el perfil
  `pq` (ML-DSA firma de forma aleatorizada); por eso el caso nuevo se insertó, las demás
  entradas quedaron sin cambios.

Verificado en el código (paso 4.3, 2026-12-21):
- Records de direcciones (2) en las tres implementaciones contra
  `vectors/address-record.json` (de Go): 6 records válidos generados de forma idéntica byte a
  byte (classic, pq con y sin `static-ek`, 16 direcciones, dirección de relay), 35 no válidos,
  el caso límite R = elemento neutro, 3 secuencias para el almacén (`seq` más alta,
  futuro y caducidad, almacén lleno).
- Ed25519: Go `crypto/ed25519` y Rust `verify` (no `verify_strict`) verifican sin
  cofactor; JS (noble) solo con cofactor y aquí con `zip215: false`.

Verificado en el código (paso 4.2, 2026-12-21):
- Multiaddr según 2 en las tres implementaciones sin biblioteca, contra
  `vectors/multiaddr.json` (de Go): 19 formas válidas con bytes y destino de marcado, 9
  alias, 36 textos no válidos, 19 secuencias de bytes no válidas. Go (`netip`) y Rust emiten
  por sí mismos la forma canónica IPv6, JS con un formateador propio; los tres igual.
- Happy Eyeballs: si el primer intento se queda colgado, gana el segundo tras 250 ms; tras
  un fallo, el siguiente empieza de inmediato; un par erróneo en una dirección no es un
  acierto.
- `listen` en `node.json` (11.4) pasa por el mismo analizador; `vectors/config.json`
  en verde sin cambios.
- En Windows, un intento de conexión rechazado falla en Rust (tokio) solo al cabo de unos
  2 s, en Go y Node de inmediato; con varias direcciones, el desfase lo absorbe.

Verificado en el código (tras la aceptación de la Fase 3b, 2026-12-21):
- Transporte local sin límites por IP (9.2, 11.1): para las conexiones locales solo se
  aplican en las tres implementaciones `connections` y `handshakes`; 20 conexiones locales a
  la vez (por encima de `handshakeRate` y `connectionsPerIp`) pasan.
- La línea de comandos toma localmente `admin.seed` si existe el archivo (11): `admin.peers`
  muestra localmente el mismo ID de par que a través de la red.

Verificado en el código (fase 4f, gestor de conexiones, 0.111, 2026-12-23):
- `$goaway` y `421` en los tres lenguajes: un `CALL` que se cruza con el `$goaway` recibe
  `421`, y el handler no se ha ejecutado; las llamadas en curso terminan con normalidad; la
  inactividad y el cierre ordenado envían el motivo correcto.
- Pool y establecimiento: varios `nodeConnect` simultáneos marcan una sola vez; ambos lados
  conservan la misma conexión; lo directo tiene prioridad sobre el relay; dos caminos a través
  del mismo relay comparten una conexión.
- Tiempos de espera, límites, pares permanentes, hole punching automático y cambio de red,
  con un reloj y una lista de interfaces inyectados. Todo intento necesita una plaza de
  `limits.dials`, también con `"connect": false`; un intento a través de un relay necesita
  exactamente una, también si `dials` es 1.
- Balanceador: tras una llamada de prueba que no dice nada (`421`, cancelación, `notify`), la
  siguiente llamada es la llamada de prueba (`vectors/balance.json`, 7 secuencias para fallos).
- `admin.config.get` muestra todas las claves de 11.4 salvo `v`, `seed` y `appKey`.

Aún pendiente:
- Gestor de conexiones: aceptación entre los lenguajes en Docker (4f.8), también el orden de
  las clases en la red real.
- `$goaway` con el motivo 3 lo entienden todas las bibliotecas, pero todavía no lo envía
  ninguna: por encima de un límite, un nodo cierra la conexión nueva aún sin `$goaway` (9.2).
- Un `CALL` que un nodo retiene hasta la admisión (8.10) todavía no cuenta como abierto en el
  desmantelamiento. Si la conexión se cierra justo entonces, termina en el llamante con `502`
  en lugar de `421`.
- Un balanceador que reciba las conexiones a través del gestor de conexiones en lugar de marcar
  él mismo (PLANUNG VM13).
- Leer una vez el código QR con la cámara de un teléfono móvil (no hay lector de QR en el
  equipo de pruebas).
- mDNS sobre IPv6 (`ff02::fb`): las respuestas contienen AAAA, solo se consulta por IPv4.
- mDNS en Rust: con `listen` en `0.0.0.0`, solo la dirección de la ruta predeterminada (sin
  biblioteca para las interfaces); JS y Go indican todas.
- mDNS en una LAN real con varios equipos (hasta ahora un pod; en Kubernetes no hay multicast
  entre pods).
- pkarr: un relay propio como servicio (hasta ahora solo el relay de prueba en memoria); en
  Rust `https://` solo con TLS (Fase 5).
- Faltan todavía el acceso, la supresión y las revocaciones en todos los nodos de una red
  (`alligator privacy …`, 14.4; revocaciones a nodos sin conexión entre sí);
  hasta ahora, un nodo cada vez.
- Transporte local en Unix: Go solo verificado con `GOOS=linux go vet`, Rust solo escrito
  (no hay ningún destino Linux instalado); solo se ha ejecutado la named pipe. Ejecutarlo en
  CI en Linux.
- Límite de tasa para `$revocations` (8.8, PUEDE) junto con los demás límites de tasa.
- CEL: comparar las bibliotecas en los tres lenguajes (mismos resultados, límite de coste,
  tratamiento de bytes y valores CBOR). Primero para el engine en JS.
- Editor de grafos: probar Drawflow, Rete.js, LiteGraph.js sin paso de compilación.
- Hole punching: tasa de éxito con TCP fuera del entorno de pruebas (routers reales,
  telefonía móvil), también para el modo de solo marcado en TS (desde 0.77).
- YubiKey: si los bloques de Biscuit se pueden firmar con una clave Ed25519 en la
  YubiKey.

## Anexo B: Vectores de prueba (por crear)

- Peer-ID: semilla → clave pública Ed25519 → Peer-ID binario → forma de texto, para ambos
  perfiles; en el perfil `pq` con el par de claves ML-KEM derivado (`d ‖ z`, `ek`, hash).
- Ed25519 → X25519 (privada y pública).
- Handshake Noise IK completo con claves efímeras fijas, incluidas las cargas de HELLO.
- Frames: bytes para cada ejemplo de frame.
- Bytes del manifiesto y `manifest-hash` para un manifiesto de ejemplo, el manifiesto vacío
  (`80`, hash `fc8447d55641beee0c65d385e8d8539a`) y uno cuyo orden según UTF-8 difiere del
  orden según UTF-16; desde 0.84, ID en el borde del rango del protocolo
  (2^20 − 1 y 2^21 válidos, 2^20 y 2^21 − 1 no válidos, 7.1).
- Valores CBOR según 5.4 (válidos y no válidos, también codificaciones no canónicas).
- Registro de direcciones (con `external_aad`), entrada de revocación y ticket para un par de
  ejemplo.
- Invitación (`vectors/invite.json`, creado): válida, demasiado larga, selección de las
  direcciones, alias con enlaces, no válidas, `code-hash`, `id` y número de comparación
  (2, desde 0.81); desde 0.83, registros de datos en `invites/` (2 válidos, 13 no válidos).
- Máquina de estados (`vectors/call-states.json`, creado): 35 secuencias de eventos para
  llamante y llamado en kind 0 a 3 con frames, notificación a la aplicación, estado y
  créditos tras cada paso. Las expectativas las calcula un modelo propio
  (`vectors/call-states.py`), no una de las tres implementaciones.
- Perfil `pq` (`vectors/noise-ik-pq.json`, creado): handshake completo con claves efímeras
  fijas y aleatoriedad ML-KEM fija, con los HELLO, `h`, `k1`, `k2`, `ss-e`, `ss-r`,
  `ss-i`, `k1'` y `k2'`, para cinco casos: ambas claves conocidas, primer contacto con
  `static-ek-i`, obtención de `static-ek-r`, el respondedor no conoce `ek-i`, ambas
  conocidas en el nivel 1. Orden de la aleatoriedad ML-KEM: iniciador 64 bytes de KeyGen
  (`d ‖ z`), después 32 bytes de Encaps a `ek-r`; respondedor 32 bytes de Encaps a `kem-ek`,
  después 32 bytes a `ek-i`.
- Metadatos: tamaños objetivo de Padmé para una lista de longitudes; mensaje con `PAD`; HELLO
  con 0 y 8 `token-ref` del mismo tamaño; texto en claro en el nivel 2; ID mDNS oculto y
  entrada pkarr cifrada para un `appKey` de ejemplo.
- Root-ID, sello ML-DSA-65 y revocación con dos firmas.
- Texto del token (`alt1…`), archivo de clave del root con frase de contraseña fija y sal
  fija.
- Biscuit (creado): comprobación previa según 8.2 con la lista de permitidos para v3.0
  (`vectors/token-precheck.json`, 25 casos); tokens y revocación (perfil `classic`) de
  `alligator` con decisiones según 8.5 (`vectors/tokens.json`).
- Authorizer (`vectors/authorizer.json`, creado): secuencias de presentación, llamadas y
  revocaciones con resultado esperado y procedencia de la caché, ambos perfiles; facts de una
  llamada como texto Datalog (8.3), también el token de otro par (resultado `holder`, 8.7).
  Los límites fijan 1000 ms en lugar de 5 ms para que los resultados no dependan de la
  carga; solo la secuencia «límite de tiempo superado» fija 0 ms.
- Revocación (`vectors/revocation.json`, creado): 25 entradas en ambos perfiles
  (3 válidas, 22 no válidas: `external_aad`, root ajeno, cabecera, codificación, longitud
  del ID, orden y número de las firmas, clave ML-DSA) y una secuencia de 15 pasos para el
  almacén (resultados según 8.8, respuestas a `since`, borrado después de `until`).
- Configuración (`vectors/config.json`, creado): 24 casos para `node.json` con el resultado
  completo o bien todos los errores (ruta, código), 14 textos para `access.datalog` con
  facts y texto canónico o bien línea del error (11.4, 8.4). Desde 0.82 también roots con
  ámbito, desde 0.83 `invite`, desde 0.100 `mdns` y `connect` (0.111: 164 casos para
  `node.json`).
- Esquemas (`vectors/schema.json`, creado): 60 casos (esquema como JSON, valor como CBOR en
  hex) con la primera infracción (ruta, motivo, mensaje) y las descripciones de los 23
  métodos de administración (7.2, 9.3, 11.1).
- Protección de datos: entrada de revocación con `until`.
- Registro de auditoría (`vectors/audit.json`, creado): `log-key`, seudónimos de dos pares,
  23 direcciones (15 válidas con grafía y abreviación, 8 no válidas), 6 entradas como CBOR
  y una secuencia de 16 pasos (tasa 3: descarte, `dropped`, abreviación, borrado).
- Dirección de relay como Multiaddr; items de `node.relay.connect` como flujo de bytes con
  handshake interno; secuencia `node.nat.punch`/`node.nat.sync`.
- Balanceo de carga: selección por hashing Rendezvous para claves y listas de proveedores
  fijas (misma elección en los tres lenguajes); filtrado según `must` y valor `f` para
  ejemplos de `load`, `hw` y `needs`.
- Flujos de trabajo: documento de flujo con `flow-hash`; orden de los pasos; expresiones CEL
  con los resultados esperados en los tres lenguajes.
- Máquina de estados (anexo E): secuencias de eventos con los estados y frames esperados.

## Anexo C: CDDL

```cddl
peer-id        = peer-id-classic / peer-id-pq
peer-id-classic = bstr .size 34           ; 0xED 0x01 ‖ clave pública Ed25519
peer-id-pq     = bstr .size 68            ; 0x81 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-KEM-ek)
root-id        = peer-id-classic / bstr .size 68   ; pq: 0x82 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-DSA-pk)
kem-ek         = bstr .size 1184
kem-ct         = bstr .size 1088
hash16         = bstr .size 16
multiaddr      = bstr                     ; multiaddr binaria
token-ref      = hash16
manifest-hash  = hash16

features = uint                           ; bits 0–1: nivel de metadatos 0–2 (3 no válido), si no 0
pad      = bstr

hello-i = hello-i-classic / hello-i-pq
hello-r = hello-r-classic / hello-r-pq
hello-i-classic = [features, peer-id-classic, manifest-hash, ? [* token-ref], ? pad]
hello-r-classic = [features, manifest-hash, ? [* token-ref], ? pad]
; la lista y pad se distinguen por el tipo; desde el nivel de metadatos 1 ambos son obligatorios (4)
hello-i-pq      = [features, peer-id-pq, manifest-hash, [* token-ref],
                   kem-ek, kem-ct-r: kem-ct / null, static-ek-i: kem-ek / null, ? pad]
hello-r-pq      = [features, manifest-hash, [* token-ref],
                   kem-ct, kem-ct-i: kem-ct / null, static-ek-r: kem-ek / null, ? pad]
; pq: kem-ek 1184 bytes, kem-ct 1088 bytes; un valor ausente es CBOR null, un bstr vacío
; o de otra longitud no es válido. Obtención (4.1): kem-ct-r = null y static-ek-i = null
; en HELLO_I; kem-ct-i = null y static-ek-r presente en HELLO_R.

frame  = notify / call / item / done / error / credit / pad-frame
notify = [0, method: u53, args: [* any]]
call   = [1, id: u53, method: u53, args: [* any]]
item   = [2, id: u53, value: any]
done   = [3, id: u53, ? result: any]
error  = [4, id: u53, code: u53, ? message: tstr .size (0..1024)]
credit = [5, id: u53, n: u53]
u53    = 0..9007199254740991                ; 2^53 − 1 (5.4)
pad-frame = [6, bstr]

manifest = [* [name: tstr, id: 8..9007199254740991, kind: 0..4]]   ; nombres únicos, orden estricto, no vacíos, sin $ inicial

cose-sign1 = [protected: bstr, unprotected: {}, payload: bstr, signature: bstr .size 64]

address-record-payload = [peer-id, seq: 0..9007199254740991, [0*16 multiaddr],
                          ttl: 1..604800, ? static-ek: kem-ek]   ; sin static-ek ≤ 1 KB, determinista (2)
update-payload         = [root: root-id, version: tstr, date: uint, notes: tstr,
                          files: {+ tstr => [url: tstr, sha256: bstr .size 32, size: uint]}]
                          ; firmado como una revocación, external_aad "alligator/2 update" (11.5)
revocation-payload     = [root: root-id, seq: uint, revocation-id: bstr .size 64,
                          until: uint]                     ; 0 = para siempre (8.8)
; codificado de forma determinista, seq y until ≤ 2^53−1, cabecera unprotected vacía (8.8)
; pq: revocación como COSE_Sign con dos firmas (Ed25519, ML-DSA-65)

ticket-payload = [peer-id, [0*16 multiaddr], ? static-ek: kem-ek]   ; texto: "alg1" ‖ base32(cbor), determinista, sin static-ek ≤ 1 KB (2)
invite-payload = [[peer-id, [0*16 multiaddr]], code: bstr .size 16, expires: uint, flags: uint, ? net: tstr .size (1..256)]
                 ; texto: "ali1" ‖ base32(cbor), determinista, ≤ 1 KB, generado ≤ 300 caracteres; expires, flags ≤ 2^53−1 (2)

token-result = [token: bstr, ? seal: bstr .size 3309, ? root-pq-key: bstr .size 1952]   ; $token
invite-args   = [code: bstr .size 16, ? back: [root-id, token-result]]   ; $invite (7.1), desde 0.84; back desde 0.85
invite-result = [root-id, token-result, ? devices: [+ peer-id]]   ; $invite; devices desde 0.94
invite-renew-args   = [? token-ref]                           ; node.invite.renew (2), desde 0.86
invite-renew-result = [root-id, token-result, ? devices: [+ peer-id]]   ; devices desde 0.94
device-args   = [peer-id]          ; node.devices.revoke (75) → uint, .lost (76) y node.invite.gone (77) → null, desde 0.94

; registro de auditoría (9.3, 14.3); archivos en audit/ como secuencia CBOR (11.4)
audit-entry = [time-ms: uint, kind: "forbidden" / "token" / "conn" / "rejected" / "invite" / "dropped",
               peer: bstr .size 16 / null, ip: tstr / null, detail: tstr]

; API de administración, parte de lectura (11.1)
admin-status = {"version": tstr, "profile": "pq" / "classic", "metadata-level": 0..2,
                "peer-id": bstr, "uptime-s": uint, "connections": uint,
                ? "reach": "public" / "private" / "unknown",   ; 13.2, desde 0.72
                ? "addresses": [* tstr],       ; direcciones del registro propio en forma de texto
                ? "relays": [* {"address": tstr, "reserved": bool}],  ; 13.3, solo con "use", desde 0.74
                ? "groups": [* tstr],          ; grupos de los tokens propios (11.1), desde 0.95
                ? "keep": [* {"peer": tstr, "state": peer-state, ? "retryInS": uint}]}  ; 13.1, solo con connect.keep, desde 0.102
                                               ; retryInS solo en el estado "backoff"
peer-state   = "idle" / "connecting" / "direct" / "relayed" / "punching" / "backoff" / "closing"   ; 13.1
peer-info    = {"peer-id": bstr, "address": tstr, "since": uint, "direction": "in" / "out",
                "open-calls": uint, ? "end": uint,     ; tiempos en ms; "end" solo con live
                "via": "direct" / "relay", "keep": bool}  ; 13.1, aquí desde 0.102; keep: par permanente

; API de administración, parte de escritura (11.1)
group       = [name: tstr, methods: [* tstr], prefixes: [* tstr]]
root-scope  = {"prefixes": [* tstr], "groups": [* tstr]}  ; 8.12, desde 0.96 (0.82–0.95: {"id", "groups"})
root-info   = {"id": root-id, ? "scope": root-scope}    ; admin.roots.info
node-config = {"profile": "pq" / "classic", "mode": "closed" / "open", "listen": [* tstr],
               "announce": [0*16 tstr] / null, "local": tstr / false / null,
               "roots": [* (tstr / {"id": tstr, "scope": root-scope})],  ; objeto desde 0.96
               "access": tstr / null, "limits": {* tstr => uint},
               "metadata": 0..2, "adminRemote": bool,
               ? "trustGroupsFrom": [* tstr] / null,      ; desde 0.95
               "mdns": {"answer": bool, "ask": bool},     ; desde 0.100
               "connect": {"pkarr": bool, "lookup": bool, "punch": bool, "keep": [0*16 tstr]} / false,
                                                          ; desde 0.100, keep y false desde 0.102
               "pkarr": [0*8 tstr], "load": bool, "hw": hw / null,
               "nat": {"observe": bool, "dialback": bool, "punch": bool},
               "portMapping": bool, "relay": {"serve": bool, "use": [0*4 tstr]},   ; estas tres aquí desde 0.111
               "ws": {"origins": [* tstr], "trustedProxies": [* tstr],
                      "tls": {"cert": tstr, "key": tstr} / null},
               "proxy": tstr / false / null,
               "invite": {"groups": [1*16 tstr], "confirm": bool} / null}     ; valores como en 11.4
; invitaciones en quien invita (2, 11.1, 11.4), desde 0.83
invite-record = [code-hash: bstr .size 32, groups: [1*4 tstr], uses: uint, expires: uint,
                 valid-s: uint, flags: uint, anywhere: bool, created: uint,
                 label: tstr / null, net: tstr / null, [* invite-redemption]]
                ; archivo invites/<id>, determinista; tiempos en segundos Unix
invite-redemption = [peer: peer-id, time: uint, sas: uint, until: uint,
                     [* [token-bytes: bstr, ? seal: bstr]]]   ; se rellena a partir del canje
invite-create = {"groups": [1*4 tstr], ? "uses": 1..100, ? "expiresS": 60..2592000,
                 ? "validS": 3600..7776000, ? "confirm": bool, ? "mutual": bool,
                 ? "device": bool, ? "net": bool, ? "anywhere": bool,
                 ? "label": tstr .size (0..64)}
invite-info = {"id": tstr, "groups": [* tstr], "uses": uint, "expires": uint,
               "valid-s": uint, "flags": uint, "anywhere": bool, "label": tstr / null,
               "created": uint, "redeemed": [* {"peer": peer-id, "time": uint,
               "until": uint, "sas": tstr}]}
invites-accept-result = {"peer": peer-id, "root": root-id, "ref": bstr .size 16,   ; desde 0.84
                         "sas": tstr, "back": bool, "device": bool}                  ; desde 0.85, device desde 0.94
; dispositivos propios (2, 11.4), desde 0.94: archivo invites/devices, determinista
invite-devices = [[* [peer-id, root-id, lost: bool, [* [op: 0..1, peer-id]]]],   ; op 0 revocación, 1 perdido
                  [* [contact: peer-id, lost: peer-id]]]                          ; pendientes de entregar
invite-device-info = {"peer": peer-id, "root": root-id, "lost": bool, "waiting": uint}
invites-lost-result = {"revoked": uint, "waiting": uint}
invite-pending = {"id": tstr, "peer": peer-id, "label": tstr / null, "groups": [* tstr],
                  "sas": tstr, "since": uint, ? "end": uint}   ; desde 0.85; ms; "end" solo con live

; acceso y supresión (14.4)
privacy-export = {"peer-id": bstr, "tokens": [* token-bundle], "log": [* audit-entry],
                  "connections": [* peer-info], "keys": [* bstr],
                  "invites": [* {"id": tstr, "label": tstr / null, "time": uint,
                                 "until": uint, "sas": tstr}]}     ; "invites" desde 0.84
token-bundle   = [token-bytes: bstr, ? seal: bstr, ? root-pq-key: bstr]   ; como $token
privacy-delete = {"deleted": {"tokens": uint, "keys": uint, "invites": uint},   ; "invites" desde 0.84
                  "retained": {"log": uint, "log-until": uint / null, "revocations": uint,
                               "connections": uint}}

; métodos del protocolo (sección 7.1)
goaway-args    = [? reason: uint]          ; $goaway (6.6), NOTIFY a 2^20; 0 fin, 1 inactividad, 2 duplicada,
                                           ; 3 límite, 4 directa; ausente o desconocido como 0; desde 0.111
describe-result = {* tstr => description}
description    = {? "desc" => tstr, ? "usage" => tstr, ? "args" => schema,
                   ? "item" => schema, ? "input" => schema, ? "result" => schema,
                   ? "idempotent" => bool,
                   ? "needs" => needs,
                   ? "timeoutS" => 0..86400}
needs       = {? "must" => requirement, ? "should" => requirement, ? "important" => [* resource]}
            / {? "cpu" => 0..100, ? "ram" => uint, ? "net" => uint}      ; forma de 0.8 = "should"
requirement = {? "cpu" => {? "cores" => uint, ? "score" => uint, ? "free" => 0..100},
               ? "ram" => uint,
               ? "gpu" => {? "vram" => uint, ? "score" => uint, ? "api" => [* tstr], ? "free" => 0..100},
               ? "net" => {? "up" => uint, ? "down" => uint},
               ? "groups" => [+ tstr] / [+ [+ tstr]]}       ; 13.5, desde 0.95
resource   = "cpu" / "gpu" / "ram" / "net"
schema = {"t" => "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
               / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id",
          ? "opt" => bool, ? "min" => int / float, ? "max" => int / float,
          ? "items" => schema, ? "fields" => {* tstr => schema}, ? "values" => schema,
          ? "elems" => [* schema], ? "enum" => [* any], ? "desc" => tstr}

; administración (sección 11)
token-text = tstr                         ; "alt1" ‖ base32(cbor token-result)
root-file = {"v" => 1, "kdf" => ["argon2id", bstr .size 16, uint, uint, uint],
              "nonce" => bstr .size 24, "ct" => bstr}

; conexiones (sección 13)
hold-args      = []                                 ; node.conn.hold (13.1), sin items, resultado null
relay-request  = [conn-id: uint, from: peer-id]      ; item de relay.reserve
punch-args     = [[* multiaddr]]                    ; nat.punch, resultado con la misma estructura
load           = {"cpu" => 0..100, "ram" => uint, "net" => uint, "open" => uint, "max" => uint,
                  ? "gpu" => 0..100, ? "vram" => uint, ? "hw" => hw}
hw             = {? "cpu" => {"cores" => uint, "score" => uint}, ? "ram" => uint,
                  ? "gpu" => [* {"vram" => uint, "score" => uint, "api" => [* tstr]}],
                  ? "net" => {"up" => uint, "down" => uint}}
; dirección de relay: <multiaddr del relay>/alg-relay/<peer-id del relay>, código 0x300003

; flujos de trabajo (sección 12, opcional)
flow = {"name" => tstr, "kind" => 0..3, ? "desc" => tstr,
        "args" => schema, "result" => schema, ? "item" => schema, ? "input" => schema,
        "steps" => {+ tstr => step}, "result-expr" => tstr, ? "layout" => any}
step = {"call" => [[+ peer-id], tstr], "args" => tstr, ? "if" => tstr, ? "each" => tstr,
        ? "out" => bool, ? "timeout-ms" => uint, ? "retry" => 0..5, ? "fallback" => tstr}
present-args    = [[* token-ref]]
```

## Anexo D: Cambios

### 0.110 → 0.111 (El gestor de conexiones en la especificación, PLANUNG 4f.9)

Describe lo que hace el código en TS, Go y Rust desde los pasos 4f.1 a 4f.7:

- **6.4, 6.6, 7.1, Anexo C**: `$goaway` (ID 2^20, `NOTIFY` con motivo 0–4) y el código de error
  `421`: un lado anuncia que ya no acepta llamadas; las que están en curso terminan con
  normalidad y las nuevas reciben `421`. El cierre ordenado y la terminación del nodo empiezan
  así.
- **5, 9.2**: El idle timeout envía `$goaway` con el motivo 1; un `node.conn.hold` abierto
  cuenta como llamada abierta. También un `ERROR 421` en respuesta a `$ping` es una señal de
  vida.
- **5.2**: Las conexiones directas tienen prioridad sobre las que pasan por un relay, y las que
  van a través de la red, sobre las locales; el transporte local queda fuera de la regla.
  Desmantelamiento con `$goaway`: cuando lo han dicho ambos lados, se cierra de inmediato; si
  no, tras 2 s de calma. Antes, una conexión en desmantelamiento tenía que seguir atendiendo
  las llamadas entrantes; ahora, tras el `$goaway` propio, estas reciben `421`.
- **2**: Las fuentes del descubrimiento ya no son un orden; consultas moderadas mediante mDNS.
- **13.1**: Funciones de las bibliotecas, desarrollo, fuentes, carrera con clases, conexión
  compartida con el relay, primer mensaje `$manifest`, estados. `nodeCall` reintenta
  exactamente una vez y solo tras `421`; antes, el gestor podía reintentar también las llamadas
  idempotentes.
- **9.2**: `dials` y `dialsPerIp`, con más precisión: ambos se aplican también con
  `"connect": false` (`dials` no lo hacía hasta ahora en el código); marcar un relay no ocupa
  una plaza propia.
- **13.3, 13.4**: La conexión de la reserva viene del gestor; el hole punching lo activa el
  gestor, y una aplicación puede seguir haciéndolo ella misma. También TS ofrece ahora
  `node.nat.punch` solo con una dirección TCP de escucha, como exige 13.4.
- **13.5**: `closeBalancer` cierra de forma ordenada; `421` se reintenta siempre en otro sitio
  y no cuenta como error. Si la llamada de prueba termina sin decir nada sobre el proveedor, la
  siguiente llamada es la llamada de prueba (en el código, antes el proveedor quedaba pausado
  para siempre).
- **11.4, Anexo C**: `admin.config.get` indica ahora también `nat`, `portMapping` y `relay`,
  como ya exigía 11.4; `node-config`, completo.
- **13.2**: Corregido el nombre anterior de los métodos (`nat.*`, `relay.*`).
- **1, 8.11, 13.3, A.5**: Los códigos `0x300001` a `0x300003` del área de uso privado rigen de
  forma permanente; ya no está previsto registrarlos.
- **2, 9.6**: Aclarado que los registros de direcciones y las entradas pkarr se firman solo con
  Ed25519, también en el perfil `pq`, y por qué.
- **1, 4.1**: Por qué la forma textual del ID de par no lleva suma de comprobación; si la clave
  obtenida no coincide con el ID de par, es un error propio para la aplicación.
- `vectors/config.json` tiene ahora 164 casos (nuevos: casos límite de `mdns`, de `connect` y
  de los límites); `vectors/balance.json`, 7 secuencias para fallos y 40 respuestas sobre el
  reintento (`421`).

### 0.109 → 0.110 (Crear proyectos, PLANUNG PN1)

- **11.4**: Si falta el archivo de seed, el nodo lo crea él mismo al arrancar y notifica
  `newKey` (`LoadedNode` y `RunningNode` en TS, Go y Rust, una prueba por lenguaje). Antes era
  un error.
- **11**: `newKey` en la línea de arranque de los engines; `alligator new
  project|network|service` y `alligator dev`.

### 0.108 → 0.109 (Cambio de red, PLANUNG 4f.7)

- **13.1**: Cambio de red: leer las interfaces cada 30 s sin tráfico de red; un cambio
  (conjunto distinto, confirmado en la lectura siguiente, o pérdida de todas las conexiones
  directas en 5 s) trae un record nuevo con un `seq` mayor, una nueva comprobación de la
  alcanzabilidad, renueva de inmediato pkarr, las reservas y los pares permanentes, y pone a
  cero todos los tiempos de espera. Periodo de bloqueo contra las oscilaciones, de 60 s a
  30 min.
- **13.1**: Un cambio de red anula el tiempo de espera con un par. **13.2**: Tras un cambio de
  red, el nodo comprueba de inmediato su alcanzabilidad. **11.4** (`mdns.ask`): Tras un cambio
  de red, mDNS vuelve a buscar de inmediato los pares que no habían respondido.

### 0.107 → 0.108 (Directo en lugar de relay, PLANUNG 4f.6)

- **2, 13.1**: Si gana un camino a través de un relay, los intentos directos ya iniciados
  continúan hasta su plazo de handshake; un éxito tardío pasa a ser el preferido, y la conexión
  a través del relay termina con `$goaway` (motivo 4).
- **13.1, 13.4**: El gestor inicia por sí mismo el hole punching cuando la conexión preferida
  pasa por un relay y el nodo es su iniciador. Tras un fracaso, 30 min de pausa, duplicada hasta
  24 h; con los pares permanentes, después se vuelve a intentar sin que nadie lo pida; un cambio
  de red y un éxito la ponen a cero.
- **11.4**: `connect.punch` (`true` por defecto; solo surte efecto con
  `"nat": {"punch": true}`). `vectors/config.json` tiene ahora 152 casos.

### 0.106 → 0.107 (Invitaciones en el comando, PLANUNG BA8)

- **2**: Las direcciones de una invitación nueva contienen, después de las del registro, las
  direcciones de escucha vinculadas, excepto `0.0.0.0` y `::`, sin duplicados; un nodo en
  127.0.0.1 o en la LAN ya no necesita `announce` para ello. Igual en TS, Go y Rust
  (`listenMultiaddrs` / `ListenMultiaddrs` / `listen_multiaddrs`, una prueba por lenguaje).
- **11.1**: `admin.config.set` acepta `invite` (map); como en `limits`, solo cambian las claves
  indicadas. Esquema en `vectors/schema.json` y en los tres lenguajes.
- **11**: `node call … --peer … --as <node.json>` llama con la identidad de ese nodo y con los
  tokens que tiene como holder.

### 0.105 → 0.106 (Engines y cancelación en el comando, PLANUNG BA5, BA6, BA9)

- **11**: `alligator run` transmite todas las líneas del engine salvo la línea de arranque,
  también `console.log` de los módulos; si al cabo de 15 s no hay línea de arranque, un aviso;
  texto de arranque según la procedencia (nodo integrado, módulos, programa); Ctrl+C notifica
  «nodo detenido», un segundo Ctrl+C termina el engine de inmediato.
- **11**: Ctrl+C en `node call` envía CANCEL (499) y termina de forma ordenada; un segundo
  termina de inmediato.

### 0.104 → 0.105 (Informe de carga sin las consultas propias, PLANUNG BA7)

- **13.5**: `open` en `node.load.get` y `node.load.watch` cuenta ya solo las llamadas entrantes
  en curso de la aplicación. Antes contaban también la propia consulta, cada `node.load.watch`
  abierto y los holds, de modo que, en el modo `cost`, un nodo que informaba quedaba por detrás
  de los nodos sin informe. Igual en TS, Go y Rust, con una prueba por lenguaje. La fórmula se
  mantiene: sin informe sigue rigiendo `cpu = 50`; así, un nodo que informa, con al menos un
  50 % de CPU libre y sin llamadas abiertas, queda a la par o por delante.

### 0.103 → 0.104 (Destinos, mensajes y salida del comando, PLANUNG BA2–BA4)

- **11**: Sin destino, `alligator node …` toma el recordado y, si no lo hay, el `node.json` de
  la carpeta de trabajo; `--node`, también como carpeta. Un ticket sustituye al ID de par y a la
  dirección (`--peer alg1…`, `node connect <ticket>`, `token issue <ticket>`), y el perfil se
  deduce del ID de par. `alligator --version`.
- **11**: «Ningún nodo en ejecución» en lugar de un error de handshake si en la dirección no
  escucha nadie (Rust: nueva variante `TransportError::Unreachable` para una pipe o un socket
  que faltan y para TCP rechazado); explicaciones de los códigos 403, 404, 429, 499, 502, 503,
  504; indicación de `--file` si falta el archivo de Root; las direcciones convertidas por Git
  Bash se rechazan con una indicación.
- **11**: Tiempos y direcciones legibles, `node methods --own`, métodos de protocolo por el
  nombre en `node call`, tabla alineada de `--candidates` con ID de par abreviados.
- **7.2, Anexo C**: Las descripciones de `node.conn.hold`, `node.invite.renew`,
  `node.devices.revoke`, `node.devices.lost` y `node.invite.gone`, sin
  números de PLANUNG, iguales en TS, Go y Rust (una prueba por lenguaje mediante `$describe`).

### 0.102 → 0.103 (Paquete npm con JavaScript, PLANUNG BA1)

- **A.1**: El paquete npm `alligator` entrega JavaScript con `.d.ts` desde `dist/`
  (`npm run build` con `tsc`; `npm pack` y `npm publish` compilan por sí mismos mediante
  `prepack`). `exports` apunta con `alligator`, `alligator/browser` y `alligator/bin/node` a
  estos archivos; `files` incluye solo estos, el README y las licencias. Motivo: Node.js no
  elimina los tipos en los archivos bajo `node_modules`
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`); instalado desde el registry, el paquete no
  funcionaba hasta ahora. El desarrollo, las pruebas y los ejemplos siguen sin paso de
  compilación.

### 0.101 → 0.102 (Pares permanentes, PLANUNG 4f.5)

- **13.1**: El gestor establece al iniciar los pares permanentes de `connect.keep`, los
  mantiene y los restablece por sí mismo tras una pérdida (1 s ±20 %, tras un `$goaway` de
  inmediato, tras un fallo o un `$goaway` por un límite después del tiempo de espera). Nuevo
  método `node.conn.hold` (ID 82, kind 2, sin derecho): mantiene la conexión abierta sin
  bytes y termina con `$goaway`. `"connect": false` desactiva la búsqueda. Las reservas en
  los relays toman su conexión del gestor.
- **5**: Un `node.conn.hold` abierto no provoca ningún `$ping`.
- **9.2, 11.4**: Nuevo límite `limits.holds` (256, 0–65 536). `connect` tiene `keep`
  (como máximo 16 ID de par o tickets, ningún ID de par repetido, no el propio);
  `"connect": false` sigue siendo `false` en la configuración comprobada (antes el objeto con
  ambas partes desactivadas). `vectors/config.json` tiene ahora 150 casos.
- **11.1, Anexo C**: `admin.status` con `keep` (par, estado, `retryInS`), solo con
  `connect.keep`; `peer-info` con `via` y `keep`.

### 0.100 → 0.101 (Tiempo de espera y límites del gestor de conexiones, PLANUNG 4f.4)

- **13.1**: Durante el tiempo de espera tras un intento de conexión fallido llega al instante
  el error `backoff` con el tiempo restante, sin tráfico de red. Nuevas indicaciones lo
  anulan: una dirección nueva de la aplicación o un record con un `seq` mayor.
- **9.2, 11.4**: Nuevos límites `limits.dials` (8, 1–256), `limits.dialsPerIp` (10,
  1–1000) y `limits.keyFetchesPerIp` (10, 1–10 000); `vectors/config.json` tiene ahora 141
  casos. Las conexiones propias cuentan para `connections` y `connectionsPerPeer`; cuando se
  alcanza uno de ellos, el nodo no establece conexiones (error `limit`). El límite de
  obtención de claves estáticas por IP (10 por minuto) está ahora implementado (PLANUNG Q9).
- **9.3**: Entrada `rejected` con `keyFetch` cuando una obtención de claves estáticas supera
  el límite por IP.

### 0.99 → 0.100 (Encontrar direcciones, PLANUNG 4f.3)

- **11.4, 14.2**: `mdns` es un objeto `{"answer", "ask"}` (sigue admitiendo `true`/`false`)
  y está **desactivado por defecto** (antes `true`; decisión del usuario sobre VM22, en 14.2
  entre los valores por defecto). `ask` con el nivel de metadatos 2 es un error `conflict`.
  Nueva clave `connect` con `pkarr` y `lookup` (ambos activados por defecto).
  `admin.config.get` muestra ambos como objeto; `vectors/config.json` tiene ahora 138 casos.
- **8.3, 7.1**: Contradicción corregida: 7.1 exige el derecho `$lookup` para los records
  ajenos, pero 8.3 no admitía `$` en los nombres, y los nombres de método con `$` no daban
  ningún fact (8.5). Así nadie obtenía nunca records ajenos a través de la red. Ahora
  `$lookup` es el único nombre con `$` admitido en `right` y en las restricciones.
- Al establecer conexiones: las conexiones por el transporte local (11.1) quedan fuera de la
  regla de 5.2. El nodo no cierra ninguna porque se añada una conexión de red de la misma
  identidad, y prefiere una conexión de red mientras haya una (PLANUNG 4f.3, hallazgo 4 de
  4c.8). El texto de 5.2 sigue con 4f.9.

### 0.98 → 0.99 (Recarga de los certificados según su contenido, PLANUNG ZBB6; nombre del crate del comando, PUB1)

- **3.1**: El certificado y la clave de un servidor WebSocket con TLS se consideran cambiados
  cuando ha cambiado su contenido, no su fecha de modificación. Las copias conservan la
  fecha de su origen (`cp -p`, `rsync -t`, copiar en Windows), y la fecha avanza a saltos
  gruesos; un par nuevo con una fecha antigua no se cargaba nunca hasta ahora. Las tres
  implementaciones comparan antes de cada handshake el contenido de ambos archivos con el
  leído por última vez; un par que no se carga no se vuelve a intentar hasta el siguiente
  cambio.
- Solo un nombre, ningún protocolo: el crate del comando se llama `alligator-is-cli` (antes
  `alligator-cli`), para que ambos crates empiecen por `alligator-is`. El programa se sigue
  llamando `alligator`; se instala con `cargo install alligator-is-cli`.

### 0.97 → 0.98 (Nombres de paquetes para la publicación, PLANUNG PUB1)

- Solo nombres, ningún protocolo: el módulo de Go se llama `alligator.is/go` (el paquete
  sigue siendo `alligator`), el paquete npm `alligator` (antes `@alligator/core`, el motor
  de Node.js `alligator/bin/node`), el crate de Rust `alligator-is` (en el código sigue
  siendo `alligator`, porque `alligator` está ocupado en crates.io); el comando sigue siendo
  el crate `alligator-cli` con el programa `alligator`. Las entradas anteriores usan los
  nombres antiguos.
- Versiones: el paquete npm y los crates empiezan en 2.0.0 (en npm ya hay versiones 1.x del
  predecesor), hasta entonces `2.0.0-alpha.0`; el módulo de Go se queda en v0 (a partir de
  v2 la ruta necesitaría `/v2`).
- Archivos de licencia también en `js/`, `rust/` y `cli/` (npm y crates.io empaquetan solo la
  carpeta del paquete).

### 0.96 → 0.97 (Tokens por cada par remoto, PLANUNG EL26)

- **8.7**: Selección de los tokens propios según el par remoto para HELLO_I, HELLO_R,
  `$token` y `$present`: primero los vinculados a él (`held/<ref>.from`), después los no
  vinculados, nunca los que son solo de otros nodos, como máximo 8; hacia el relay, la
  selección para el relay.
- **11.1**: `admin.tokens.put` presenta un token nuevo únicamente en las conexiones a cuya
  selección pertenece.
- **A.5**: Comprobación «tokens por cada par remoto».

### 0.95 → 0.96 (Ámbito por root, unificado con los roots con ámbito de 4c.2)

- **8.12** (nuevo): Ámbito por root a partir de prefijos de método y grupos. `prefixes`
  limita solo los derechos directos; los grupos del ámbito dan sus derechos de
  `access.datalog` para cualquier método salvo `admin.*`; la decisión se toma en el código,
  los grupos van como constantes en las policies, nunca los métodos de toma de control,
  `admin.*` solo con un prefijo que empiece por `admin.`; la admisión no cambia, efecto
  inmediato, solo local (PLANUNG BR1–BR12, ZB1).
- **8.5**: Los roots con ámbito de 0.82 (`{"id", "groups"}`, facts `allowed_group`) se
  eliminan: un token podía traer él mismo `allowed_group`. El root de invitación y los
  roots de los dispositivos propios figuran ahora con
  `{"prefixes": [], "groups": invite.groups}` (2, 8.12).
- **8.1, 8.4, 8.10**: Referencias a 8.12. **13.5**: grupos solo dentro del ámbito; los roots
  con ámbito no cuentan para el aviso «varios roots».
- **11.1**: `admin.roots.info` (83) y `admin.roots.scope` (84); `admin.roots.add` con un
  ámbito opcional para un root nuevo en lugar de `groups`; `admin.roots.ls` de nuevo solo
  Root-ID; protección contra la toma de control para los roots con ámbito.
- **11.4**: `roots` con objetos `{"id", "scope"}` y sus errores; la forma de 0.82 es un
  error.
- **Anexos B, C**: `authorizer.json` (secuencias con `scopes` y el paso `scope`, el token
  con `allowed_group` no alcanza nada), `config.json`, `schema.json`; `root-scope`,
  `root-info`, `node-config.roots`.
- **A.5**: Comprobación «ámbito por root».

### 0.94 → 0.95 (Grupos y zonas, paso 4e.6)

- **13.5**: `groups` en las necesidades (forma simple y forma «y»), prueba solo a partir de
  tokens de un root del llamante, caché de 60 s, `trustGroupsFrom`, `must` impuesto por el
  distribuidor, sin alternativa de reserva, motivo `groups`, comando (`--group`, `--root`,
  `--trust-groups-from`) y aplicación de escritorio (zonas).
- **7.1, 8.4**: Los grupos también como prueba frente al llamante; un nombre, un significado
  en la red.
- **8.7**: Ambos lados presentan sus tokens, el respondedor en HELLO_R.
- **11.1**: `admin.status.groups`; `admin.config.set` con `trustGroupsFrom`; token nuevo
  después de `admin.tokens.put` con `$present` en las conexiones abiertas.
- **11.4**: `trustGroupsFrom`. **14.2**: grupos solo en vivo.
- **Anexo C**: `requirement.groups`, `admin-status.groups`, `node-config.trustGroupsFrom`.
- **A.5**: Comprobación 4e.6.

### 0.93 → 0.94 (Fase 4c, paso 4c.6b)

- **2**: Dispositivos propios: bit `device` con intercambio de los roots, `devices` en los
  resultados, renovación en otro dispositivo, revocación conjunta, «dispositivo perdido»
  (PLANUNG EL23–EL25, IG1–IG13).
- **7.1**: `node.devices.revoke`, `.lost` y `node.invite.gone` (ID 75–77) en los prefijos del
  nodo. **8.10**: los dispositivos propios y los nodos que invitan están admitidos.
  **13.2**: los tres sin derecho propio.
- **11.1**: `admin.invites.lost` (78) y `.devices` (79); `.accept` con `device`.
  **11.4**: `invites/devices`, líneas `devices` y `lost` en `.from`.
- **Anexos B, C**: `schema.json` con las dos descripciones nuevas (27); `invite-result` e
  `invite-renew-result` con `devices`, `device-args`, `invite-devices`,
  `invite-device-info`, `invites-lost-result`.
- **A.2, A.5**: 4c.6b implementado.

### 0.92 → 0.93 (Biblioteca para navegador, PLANUNG WS.8)

- **3.1**: En caso de error, los navegadores cierran con Close 1000 o sin código, porque los
  scripts no pueden enviar otros códigos ni cerrar TCP de forma abrupta; el nodo toma
  cualquier frame Close como el final. Contrapresión al enviar precisada: los mensajes de
  más de 256 KB en `bufferedAmount` esperan, el fin propio los sigue. Entrega con un import
  map para `@noble/*` (PLANUNG WSB23, WSB24).
- **A.1**: `npm run build:browser` genera los archivos `.js`.

### 0.91 → 0.92 (Proxy al marcar en los tres lenguajes, PLANUNG WS.7b)

- **3.1**: Reglas para el proxy HTTP al marcar: qué variable de entorno para qué forma, forma
  del valor, `NO_PROXY`, loopback siempre directo, `CONNECT` y error en caso de rechazo,
  para qué se aplica.

### 0.90 → 0.91 (TLS para WebSocket en los tres lenguajes, proxy verificado, PLANUNG WS.7)

- **3.1**: Detrás de un proxy de confianza, `address` en `admin.peers` es solo la IP del
  cliente, sin puerto. El certificado para escuchar se comprueba antes de cada handshake TLS
  por si ha cambiado; un par escrito de forma incompleta deja vigente el antiguo (PLANUNG
  WSB11, WSB17).
- **A.3**: Versiones de los crates de Rust para TLS y para SHA-1; `rustls` con el proveedor
  `ring`, que `rustls` marca como obsoleto (PLANUNG WSB16).

### 0.89 → 0.90 (WebSocket verificado entre los lenguajes, PLANUNG WS.6)

- **11**: La línea de inicio de los motores indica en `webSockets` las URL de los listeners
  WebSocket (`ws://host:port/pfad`), `alligator run` las muestra como las direcciones TCP
  (PLANUNG WSB12).

### 0.88 → 0.89 (WebSocket implementado en TS, PLANUNG WS.3)

- **3.1**: Detrás de un proxy de `ws.trustedProxies`, una conexión cuenta para los límites
  solo a partir de la cabecera (antes la IP del cliente es desconocida); tras una petición
  rechazada, el servidor DEBERÍA seguir leyendo hasta 1 s antes de cerrar (PLANUNG WSB7,
  WSB8).

### 0.87 → 0.88 (WebSocket: direcciones y configuración implementadas, PLANUNG WS.2)

- **11.4**: `ws.origins`, `ws.trustedProxies` y `proxy` más precisos: host como en 2, puerto
  1–65535 y longitud de prefijo sin cero inicial, entradas comparadas como texto, `proxy`
  sin usuario ni ruta, `ws.tls.cert`/`.key` no vacíos; `conflict` aparece en la entrada de
  `listen` con `/tls/ws` o bien `/wss` (PLANUNG WSB3).
- **A.5**: Los vectores están disponibles: `multiaddr.json` (campo nuevo `ws`: red y URL
  según 3.1), `config.json` (`listen` con WebSocket, `ws`, `proxy`), `fuzz-corpus.json`
  (objetivo nuevo `multiaddr`, objetivo de fuzzing de Go `FuzzMultiaddr`); el punto está
  resuelto.

### 0.86 → 0.87 (Transporte WebSocket fijado, PLANUNG WS.0)

- **2**: Componentes de Multiaddr `tls` (`0x01c0`), `ws` (`0x01dd`), `http-path` (`0x01e1`)
  con reglas de orden; `/wss` solo como forma abreviada en texto, desconocido en binario;
  se pueden marcar `…/tcp/<port>/ws` y `…/tcp/<port>/tls/ws` con `http-path` opcional,
  también antes de `alg-relay` (PLANUNG WS1–WS5).
- **3.1** (nuevo): WebSocket: TLS solo donde sea necesario; URL, upgrade, sin extensiones ni
  subprotocolo, encuadre, enmascaramiento, Origin, tiempos, ping, cierre, contrapresión,
  proxies, TLS al marcar y al escuchar, proxy `CONNECT`, identidad en el navegador sin clave
  de root (PLANUNG WS6–WS21, F2–F10).
- **4, 5.3, 9.2, 13.2**: Ping según 3.1; camuflaje mediante `/tls/ws` con una nota sobre el
  doble cifrado; upgrade dentro de la duración del handshake; IP detrás de proxies de
  confianza; `node.nat.observed` detrás de un proxy `null`.
- **11.4**: `listen` con `/ws`, `/tls/ws`, `/http-path`; claves nuevas `ws` (`origins`,
  `trustedProxies`, `tls`) y `proxy`.
- **A.1, A.2, A.3, A.5**: Transporte decidido; subconjunto propio de WebSocket en los tres
  lenguajes, Rust con `sha1` y `rustls` con sus complementos (PLANUNG F1); vectores con
  WS.2.

### 0.85 → 0.86 (Fase 4c, paso 4c.6)

- **2**: Renovación con `node.invite.renew` (ID 66) en el último tercio del plazo, ambos
  tokens en el canje, renovación automática en B (PLANUNG EL17, IR1–IR6).
- **7.1**: `node.invite.renew` en los prefijos del nodo. **13.2**: sin derecho propio, como
  `node.nat.*`.
- **11.1**: `admin.tokens.remove` borra también `.from`. **11.4**: `held/<token-ref>.from`.
- **Anexo C**: `invite-renew-args`, `invite-renew-result`. El anexo B no cambia.
- **A.2, A.5**: 4c.6 implementado.

### 0.84 → 0.85 (Fase 4c, paso 4c.5)

- **2**: Confirmación por una persona con un número de comparación en ambos lados y
  contrainvitación con `back` (PLANUNG EL14, EL15, IC1–IC7).
- **7.1**: `back` es `[root-id, token-result]`; mensajes nuevos (IC1, IC7).
- **11.1**: `admin.invites.pending` (71) y `.confirm` (72); `.accept` con `back-groups`,
  resultado con `sas` y `back` (EL21, IC3, IC5, IC6).
- **Anexos B, C**: `schema.json` ampliado; `invite-args`, `invites-accept-result`,
  `invite-pending`.
- **A.2, A.5**: 4c.5 implementado.

### 0.83 → 0.84 (Fase 4c, paso 4c.4)

- **2**: Canje en A, aceptación en B con comprobación propia del token, revocación de un
  canje (PLANUNG EL9–EL12, EL16, EL18, IE1–IE10).
- **7, 7.1**: `$invite` con ID 7; los ID de 2^20 a 2^21 − 1 pertenecen al protocolo (EL22,
  IE13).
- **8.10**: `$invite` antes de la admisión; el plazo se detiene durante el canje (EL12, IE6).
- **9.2**: Frenos para `$invite` (EL11, IE2). **9.3**: se escribe la auditoría `invite`.
- **11.1**: `admin.tokens.put` con `root-id`, `admin.invites.revoke` (70) y `.accept` (73)
  (EL21, IE9–IE11). **11.4**: `held/<token-ref>.root`.
- **14.4**: Canjes en acceso y supresión (EL19, IE12).
- **Anexos B, C**: `manifest.json` y `schema.json` ampliados; `invite-args`,
  `invite-result`, `invites-accept-result`, `privacy-export` y `privacy-delete` con
  `invites`.
- **A.2, A.5**: 4c.4 implementado.

### 0.82 → 0.83 (Fase 4c, paso 4c.3)

- **2**: Invitaciones en quien invita: root de invitación en `invites/root.seed` con ámbito
  `invite.groups`, creación, registro de datos sin código, contenido del token, revocación
  mediante el root de invitación (PLANUNG EL2, EL4, EL5, EL13, EL18, IA1–IA9).
- **9.3**: Tipo de auditoría `invite`.
- **11.1**: `admin.invites.ls`, `.create`, `.remove`, `.root` (ID 67, 68, 69, 74).
- **11.4**: Clave `invite`; carpeta `invites/`; el arranque carga el root de invitación antes
  de `revocations/`.
- **Anexos B, C**: `invite.json` (`records`, `invalid_records`), `config.json`,
  `schema.json`, `audit.json` ampliados; `invite-record`, `invite-redemption`,
  `invite-create`, `invite-info`, `node-config` con `invite`, `audit-entry` con `invite`.
- **A.2, A.5**: 4c.3 implementado.

### 0.81 → 0.82 (Fase 4c, paso 4c.2)

- **8.5**: Roots con ámbito: para sus tokens solo las policies de grupo con `allowed_group`,
  ningún `right`/`right_prefix`, nunca `admin.*` (PLANUNG EL3, RB1–RB4).
- **11.1**: `admin.roots.add` con un tercer argumento `groups`, `root-pq-key` puede ser
  `null`; `admin.roots.ls` devuelve `root-scope` para los roots con ámbito.
- **11.4**: Las entradas de `roots` pueden ser objetos `{"id", "groups"}`, con rutas de
  error.
- **Anexos B, C**: `authorizer.json`, `config.json`, `schema.json` ampliados; `root-scope`,
  `node-config` con objetos en `roots`.
- **A.2, A.5**: 4c.2 implementado.

### 0.80 → 0.81 (Fase 4c, paso 4c.1)

- **2**: Invitación `ali1…`: formato, forma estricta, como máximo 300 caracteres al
  generarla, selección de las direcciones, enlace, `code-hash`, `id` y número de comparación
  (PLANUNG EL5–EL8, EL14, IV1–IV5).
- **Anexos B, C**: `vectors/invite.json`, `invite-payload`.
- **A.2, A.5**: 4c.1 implementado.

### 0.79 → 0.80 (Fase 4b, paso 4b.7)

- **A.2, A.5**: 4b.7 implementado, fase 4b aceptada: bytes y tiempo hasta la conexión a
  través del relay y hasta la directa en los 14 escenarios con hole punching (PLANUNG
  AM1–AM6); controlador `nattest` con `measure`, contadores con `iptables` en el espacio de
  nombres de A.

### 0.78 → 0.79 (Fase 4b, paso 4b.6c)

- **11.4, 13.4**: `/ip6/::/…` escucha solo por IPv6, `/ip4/0.0.0.0/…` solo por IPv4, en los
  tres lenguajes y también sin hole punching; ambas familias con dos entradas (PLANUNG J1).
- **13.2**: Candidatos solo con puertos de la misma familia (J6); por candidato, solo
  ayudantes que ven al nodo desde la IP de ese candidato, al menos 2; si no, queda sin
  verificar; `private` solo con al menos un candidato verificado (J5). Mapeo de puertos solo
  IPv4, sin habilitación automática para IPv6 (J4).
- **13.4**: IPv6 detrás del cortafuegos de un router sin NAT: candidatos, direcciones de
  privacidad, familias mezcladas (J2, J3, J7).
- **A.2, A.5**: 4b.6c implementado; entorno Docker con IPv6. Hallazgo abierto sobre B7 y
  8.10: un par que marca y calla tras el handshake se desconecta a los 10 s (A.5).

### 0.77 → 0.78 (Fase 4b, paso 4b.6d)

- **11.4, 13.2, 13.4**: `nat` también por separado: `{"observe", "dialback", "punch"}`, las
  entradas que faltan valen `true`; `true`/`false` activan o desactivan todo (PLANUNG
  Y1–Y5). Sin `punch` no hay hole punching ni puerto compartido.
- **A.2, A.5**: 4b.6d implementado; 4 vectores de configuración nuevos.

### 0.76 → 0.77 (Fase 4b, paso 4b.6b)

- **13.4**: Modo de solo marcación para implementaciones sin puerto compartido (TS): puerto
  propio X sin listener, dirección pública mediante una sonda desde X, candidatos primero
  con X, reintento tras RST, en Windows uno tras otro (PLANUNG X1–X7); `nodeHolePunch`.
- **A.2, A.5**: 4b.6b implementado; comprobación en Docker con TS en ambos lados.

### 0.75 → 0.76 (Fase 4b, paso 4b.6)

- **8.10**: Las conexiones salientes propias no se cierran una vez vencido el plazo; el par
  no admitido recibe `403`.
- **11.4**: `portMapping`.
- **13.2**: Mapeo de puertos mediante UPnP-IGD con duración, renovación y borrado (PLANUNG
  D7).
- **13.4**: Antes de responder, B consulta su IP pública (D5); `node.nat.sync` sin derecho
  también como `NOTIFY`; la escucha en `0.0.0.0` solo por IPv4; marcación con identidad
  propia (`node_dial`, `NodeDial`, `nodeDial`); TS más adelante con modo de solo marcación
  (4b.6b).
- **A.2, A.3, A.5**: 4b.6 implementado; bibliotecas; comprobación en Docker con NAT real.

### 0.74 → 0.75 (Fase 4b, paso 4b.5)

- **13.4**: Hole punching más preciso: ID, roles, quién gana, reglas para los candidatos,
  límites, solo a través de un relay, activación, Windows (PLANUNG P1–P9).
- **A.2, A.5**: 4b.5 implementado (Go, Rust; TS sin él); comprobación.

### 0.73 → 0.74 (Fase 4b, paso 4b.4)

- **2**: Las direcciones de relay se pueden marcar, después de todas las directas.
- **13.3**: Confirmación como primer item de `node.relay.reserve`; «usar relays»: cuándo
  reservar, renovar, registro, marcación (PLANUNG U1–U8).
- **11.4**: `relay.use`.
- **Anexo C**: `admin-status` con `relays`.
- **A.2, A.5**: 4b.4 implementado; comprobación.

### 0.72 → 0.73 (Fase 4b, paso 4b.3)

- **13.3**: El relay, con exactitud: activación con `"relay": {"serve": true}`, ID 63–65,
  reserva por Peer-ID, códigos de error, reenvío, flujo de bytes con un item vacío como
  final de una dirección, conexión interna sin IP (PLANUNG R1–R9).
- **11.4**: Clave `relay`.
- **A.2, A.5**: 4b.3 implementado; comprobación.

### 0.71 → 0.72 (Fase 4b, paso 4b.2)

- **13.2**: La alcanzabilidad, con exactitud: ayudantes, candidatos, mayoría, estado,
  registro (PLANUNG E1–E4). Llamada de retorno: 4 por minuto y llamante, la misma dirección
  1 vez (E6).
- **9.1, 9.2**: Límite de `node.nat.dialback` ajustado.
- **Anexo C**: `admin-status` con `reach` y `addresses`.
- **A.2, A.5**: 4b.2 implementado; el mapeo de puertos llega con el entorno de pruebas
  (4b.6, E7).

### 0.70 → 0.71 (Fase 4b, paso 4b.1)

- **13.2–13.4**: Los métodos se llaman `node.nat.*` y `node.relay.*` (prefijo del nodo, 7.1;
  PLANUNG N1). `node.nat.observed` (ID 59) y `node.nat.dialback` (ID 60) definidos con
  exactitud: forma de la dirección, `null` sobre el transporte local, solo `ip4`/`ip6` con
  `tcp`, plazo de 5 s, comprobaciones antes del recuento.
- **9.2**: como máximo 4 llamadas de retorno a la vez.
- **11.4**: Clave `nat` (valor predeterminado `true`).
- **A.2, A.5**: 4b.1 implementado; comprobación.

### 0.69 → 0.70 (Vitalidad)

- **4**: Vitalidad normativa: keepalive en ambos lados, duración máxima para las llamadas y
  los NOTIFY, plazo para un envío bloqueado solo con `timeoutS` (la pausa está permitida),
  `$ping` cuando hay llamadas abiertas sin plaza entre las llamadas propias, también antes
  de la admisión.
- **6.4, 7.1**: `504` y `$ping` ya no están «previstos».
- **7.2**: `timeoutS` en `$describe`.
- **9.2, 11.4**: Límite `handlerTimeoutS`.
- **A.2, A.5**: Vitalidad implementada; comprobación.

### 0.68 → 0.69 (Cierre ordenado)

- **6.6** nuevo: cierre ordenado (vaciar la cola, cerrar el sentido de envío, esperar el
  final del lado remoto, plazo); la named pipe se cierra del todo tras vaciarla.
- **11**: `node call` cierra de forma ordenada en lugar de enviar `$describe` después de un
  Notify.
- **A.5**: Comprobación.

### 0.67 → 0.68 (Flujos en el comando)

- **11**: `alligator node call` según el tipo: Notify, Source, Sink y Duplex con `--in` y
  `--out`, también con `--balance`.
- **A.5**: Comprobación.

### 0.66 → 0.67 (Aplicación de escritorio, paso 4e.5)

- **13.5**: `onChoose`; candidatos y carga en la aplicación de escritorio.
- **A.5**: Comprobación 4e.5.

### 0.65 → 0.66 (Comando e interoperabilidad, paso 4e.4)

- **13.5**: `alligator node call --balance` y `--candidates`; `providerState`.
- **A.5**: Comprobación 4e.4 (interoperabilidad entre tres lenguajes, comando).

### 0.64 → 0.65 (Llamadas distribuidas, paso 4e.3)

- **7.1**: Un nombre no es una prueba de procedencia; en el balanceo de carga, solo
  proveedores admitidos.
- **13.5**: Llamadas distribuidas en las bibliotecas (funciones, opciones, procedencia de
  `needs` e `idempotent`, RTT, primer informe, `only`); la repetición en los flujos, con
  exactitud.
- **A.5**: Comprobación 4e.3.

### 0.63 → 0.64 (Informes de carga, paso 4e.2)

- **7.1**: Los prefijos `admin.` y `node.` pertenecen al nodo; los métodos propios no deben
  empezar así.
- **13.5**: Los informes de carga se llaman `node.load.get` y `node.load.watch` (antes
  `load.get` y `load.watch`), para que `load` siga siendo un nombre libre para las
  aplicaciones.
- **13.5**: ID 57 y 58 como valor predeterminado; `ram` y `net` en `load` opcionales;
  medición, redondeo y cuándo envía `node.load.watch`, con exactitud; derechos para
  `node.load.*` con exactitud; `open` sobre todas las conexiones, `max` =
  `limits.inboundCalls`.
- **11.4**: Claves `load` y `hw`; ambas en `admin.config.get`.
- **A.5**: Comprobación 4e.2.

### 0.62 → 0.63 (Balanceo de carga, paso 4e.1)

- **13.5**: `cpu` en `load` opcional (omitir si no hay medición); `hw` se aplica a la
  conexión; valores desconocidos definidos con precisión (equipamiento, incluido `net.down`, no
  cumplido; valores libres cumplidos; RAM y red sin informe 0,5); niveles 0–2 con un nivel
  propio para los proveedores en su límite; extracción definida con precisión; media móvil con
  peso 0,2; por turnos sobre el mejor nivel; fija según la clave con BLAKE2s-256; secuencia
  tras fallos y `429` (5 s); claves de versiones posteriores (no cumplidas bajo `must`,
  omitidas bajo `should`). Nuevos vectores `vectors/balance.json`.
- **A.5**: verificación 4e.1.

### 0.61 → 0.62 (Esquemas para formularios, paso 5.7)

- **7.2**: tipo `union` (una de varias formas, `elems`) y `media` en `bytes`
  (formatos como tipos de medios; indicación para las herramientas, el nodo no comprueba el
  contenido). Buena formación y validación para ello; `vectors/schema.json` ampliado.
- **11**: formularios con entradas, campos opcionales y formas, también para `input`;
  los secretos ocultos, los ID bajo petición. La aplicación muestra en el centro lo que pertenece
  al área de trabajo, y en la vista general, tarjetas por nodo con valores en vivo.
- **13.5, 14.2**: informes de carga (`load.*`) desactivados por defecto, solo a petición
  expresa del nodo (clave `load`, prevista); el llamante usa los valores únicamente para
  la selección y no los almacena.
- **A.5**: verificación.

### 0.60 → 0.61 (Aplicación de escritorio, paso 5.7)

- **11**: las herramientas ofrecen formularios a partir del esquema de argumentos; los archivos
  van por flujos en trozos de hasta 60 KB, y los valores bytes individuales de hasta 60 KB
  también desde o hacia archivos.
- **A.5**: verificación 5.7.

### 0.59 → 0.60 (Aceptación de la fase 5, paso 5.6)

- **11**: las herramientas notifican una conexión que el nodo cierra tras el handshake
  como «no admitido» («nicht zugelassen») con sus causas; muestran el propio ID de par en
  ambos perfiles.
- **A.5**: aceptación en la aplicación en ambos perfiles.

### 0.58 → 0.59 (Distribución, paso 5.5)

- **11.5** nuevo: actualizaciones firmadas de la aplicación (manifiesto firmado como una
  revocación, `external_aad = "alligator/2 update"`), arranque al iniciar sesión, arranque de
  nodos con la aplicación, los procesos hijos terminan con `alligator run` y con la aplicación.
- **11**: comando `alligator release sign|show|trust`.
- **Anexo C**: `update-payload`.
- **A.3**: NSIS mediante el empaquetador de Tauri; actualizador, autoarranque y objeto de trabajo
  (job object) sin paquetes nuevos.
- **A.5**: paso 5.5 verificado.

### 0.57 → 0.58 (Aplicación de escritorio, paso 5.4: arrancar nodos)

- **11**: la aplicación arranca nodos como `alligator run`, crea nuevos y edita `node.json`;
  los nodos arrancados siguen funcionando con la ventana cerrada (icono en el área de
  notificación).
- **11.4**: JSON Schema de `node.json` a partir de la biblioteca de Rust, informativo.
- **A.3**: Tauri con la feature `tray-icon`.
- **A.5**: paso 5.4 verificado.

### 0.56 → 0.57 (Aplicación de escritorio, paso 5.3: firma)

- **11.4**: `admin.roots.add` con `root-pq-key` para un Root conocido sin clave la adopta
  de inmediato (antes, solo tras un reinicio).
- **11**: los tickets de `node.json` omiten las direcciones de escucha con puerto 0; la
  aplicación firma.
- **11.3**: regla para las herramientas que mantienen un Root desbloqueado en memoria.
- **A.3**: Monaco 0.58.0 sin envoltorio de React, `dompurify` 3.5.2 mediante `overrides`.
- **A.5**: paso 5.3 verificado.

### 0.55 → 0.56 (Aplicación de escritorio, paso 5.2)

- Sin cambios en el protocolo. **A.5**: vistas en vivo y administración verificadas en la
  aplicación.

### 0.54 → 0.55 (Aplicación de escritorio, paso 5.1; claves del balanceo de carga en inglés)

- **13.5**: todas las claves del balanceo de carga están en inglés como los demás atributos
  del protocolo: `needs` con `must`/`should`/`important`, `requirement` con `cores`,
  `score`, `free`, `net` con `up`/`down`; fórmula con `cost` y `power`. En el cable no
  cambia nada, porque todavía no había código para ello.
- **11**: `alligator ui` inicia la aplicación de escritorio.
- **A.5**: paso 5.1 verificado.

### 0.53 → 0.54 (Carpetas reorganizadas)

- Sin cambios en el protocolo. El repositorio ya no tiene una carpeta `core/`: `spec/`
  (este archivo, `PLANUNG.md`, `uebersicht.html`, `vectors/`), `js/`, `go/`, `rust/`,
  `cli/` (comando `alligator`), `interop/`, `examples/`. Las rutas como `vectors/…` en esta
  especificación son relativas a `spec/`.
- **A.5**: tras la reestructuración, verificadas todas las pruebas y el interop completo.

### 0.52 → 0.53 (Comando `alligator` en Rust, aplicación de escritorio con Tauri)

- **11, A.1, A.2**: `alligator` es un programa en Rust y sustituye a la versión en TS;
  `alligator run` con `--engine rust|node|go` y `--program`; cada motor se anuncia
  con una línea JSON.
- **A.2, A.3**: aplicación de escritorio como aplicación Tauri con React (fase 5), editor de
  grafos React Flow; WebSocket solo para aplicaciones puramente de navegador, WebTransport más
  adelante con QUIC.
- **A.3**: `argon2` de Rust para el archivo del Root; código QR y entrada oculta sin ningún
  otro crate.
- **A.5**: versión en Rust verificada contra la versión en TS y los tres nodos.

### 0.51 → 0.52 (Comando `alligator`)

- **11, 14, A.2**: la herramienta se llama `alligator` (antes `alligator-admin`); nuevo:
  `alligator run [node.json] [--module datei.ts]…` arranca un nodo.
- **A.2**: depurada la frase sobre el orden (comando, vitalidad, gestor de conexiones).
- **A.5**: `alligator run` verificado.

### 0.50 → 0.51 (Comprobar las salidas, balanceo de carga solo bajo petición)

- **9.3**: implementada la comprobación de las salidas: el llamado DEBERÍA comprobar el
  resultado y los items contra `result`/`item` (infracción → `ERROR 500` sin texto, la
  posición a `onHandlerError`); el llamante PUEDE comprobar con `validate` (`$describe` por
  conexión, cancelación con 499). Nuevos vectores `vectors/output.json`.
- **13.5**: balanceo de carga solo bajo petición; la llamada directa a un ID de par es el
  caso normal; ambas cosas sirven para el mismo método, el llamante decide en cada llamada.
  Nombre CDDL `load` en lugar de `last`.
- **4, 6.4, 7.1, A.2**: vitalidad planificada en tres niveles (keepalive por transporte,
  plazos por llamada con `ERROR 504`, `$ping` con ID 6 solo con llamadas abiertas).
- **A.5**: comprobación de las salidas verificada en los tres lenguajes; `runNode` en TS.

### 0.49 → 0.50 (Admin en alemán e inglés, comando `alligator` planificado)

- **11**: `alligator-admin` emite la salida en alemán o en inglés (idioma del sistema,
  `--lang`); `token revoke --until`; `node methods` lista funciones y flujos.
- **8.8**: el campo de las revocaciones es `until` también en el código (bytes sin cambios).
- **A.2**: planificados antes de la fase 4b un comando común `alligator` (`run` y
  administración) y la comprobación de las salidas contra `result`/`item` (9.3).
- **A.5**: catálogo de administración verificado.

### 0.48 → 0.49 (Alligator v2, atributos en inglés)

- **Nombre**: «Alligator Wire v2» se llama ahora **Alligator v2**; carpeta `alligator/core/`,
  módulo de Go `alligator`, crate de Rust `alligator`, paquete de JS `@alligator/core`.
- **Cadenas del protocolo**: `"alligator-wire/2 …"` pasa a `"alligator/2 …"` (Prologue 4,
  `net` 2, `addr` 2, `revoke` 8.8, `seal` 8.11, `mldsa` 8.11, `mlkem` 1, `pq` 4.1); la
  dirección local predeterminada en Windows es `\\.\pipe\alligator-<peer-id>`. No compatible
  con 0.48.
- **Anexo C** en inglés: `admin-status` (`profile`, `metadata-level`, `uptime-s`,
  `connections`), `peer-info` (`address`, `since`, `direction` con `in`/`out`,
  `open-calls`, `end`), `group`, `privacy-export` (`connections`, `keys`), `privacy-delete`
  (`deleted`, `retained`, `log-until`, `revocations`), `token-bundle` (`seal`),
  `audit-entry` (`time-ms`, `kind`), revocación `until`, `description`, `needs` (`must`,
  `should`, `important`), `requirement` (`cores`, `score`, `free`, `net` con `up`/`down`),
  `load` (`net`, `open`), `root-file`, `relay-request` (`from`); dirección local `local`.
- **2**: pkarr solo con relays operados por uno mismo; búsqueda mundial a través de la DHT
  propia (fase 4d).
- **A.2**: nueva **fase 4c, invitaciones** justo después de la fase 4b; la DHT propia se
  llama ahora fase 4d.
- **A.5**: cambio de nombre y código en inglés verificados; «Aún pendiente» adaptado.

### 0.47 → 0.48 (pkarr)

- **2**: pkarr definido con precisión: z-base32, paquete DNS con TXT `_alligator.<z32>`,
  división en cadenas de caracteres de 255 bytes, firma BEP44 con el tiempo en µs, API del
  relay `PUT`/`GET /<z32>`, orden de las comprobaciones al leer.
- **11.4**: clave `pkarr` (lista de relays, por defecto vacía = desactivado) y código de error
  `conflict` (pkarr con nivel de metadatos 2).
- **A.3**: pkarr implementado por cuenta propia en lugar de con bibliotecas.
- **A.5**: hallazgos al respecto; pendiente un relay público y `https://` en Rust.
- **A.2**: fase 4c (DHT propia solo para la red propia) planificada en firme.

### 0.46 → 0.47 (mDNS)

- **2**: mDNS definido con precisión: consulta por `<bid>._alligator._tcp.local` (SRV, tres
  días, QU), respuesta por unicast con SRV y A/AAAA para `<bid>.local`, TTL 10 s; ya no hay
  registro TXT con el ID oculto, ni anuncios; filtro de direcciones; reglas
  de lectura.
- **11.4**: clave `mdns` (por defecto `true`).
- **A.3**: mDNS implementado por cuenta propia en lugar de con bibliotecas.
- **A.5**: hallazgos al respecto; pendiente IPv6 y una LAN real.

### 0.45 → 0.46 (`$lookup` y registro propio)

- **2**: tabla de los rangos de direcciones (también `0.0.0.0/8`, `localhost`, `*.local`, CGNAT
  públicos); registro propio a partir de `announce` o `listen`, `ttl` 3600 s, renovado tras ¾;
  al marcar direcciones ajenas también se descarta `unix`.
- **7.1**: `$lookup`: 400 ante argumentos erróneos; registro propio para todo par admitido,
  los ajenos con el derecho `$lookup`; un solo salto y únicamente a través de conexiones por las
  que el nodo puede enviar.
- **11.4**: clave `announce` (solo en `admin.config.get`).
- **A.5**: hallazgos al respecto; multiaddrs en los pares de prueba y en admin.

### 0.44 → 0.45 (Configuración, auditoría, revocaciones, esquemas)

- **7.2**: validar los propios esquemas (motivos `schema`, `t`, `key`, `value`, `opt`,
  `missing`); un servicio con un esquema defectuoso no se crea.
- **8.8**: `seq` empieza en 1 y aumenta exactamente en 1; consulta a partir de la `seq` sin
  huecos; los ID borrados tras `until` salen también del authorizer.
- **9.3**: comprobar los items contra `input`, primera infracción `400 input…`, cancelar el
  handler.
- **11.4**: clave `local`; archivo de revocaciones con una tercera posición (`seq` sin huecos);
  los archivos diarios del registro de auditoría se recortan o se borran.
- **14.3**: limpieza también sin entradas nuevas (comprobación cada hora).
- **A.5**: hallazgos al respecto; JS cancela los demás intentos de conexión.

### 0.43 → 0.44 (ML-DSA-65 en Rust, aceptaciones en el perfil pq)

- **A.3**: ML-DSA-65 en Go `crypto/mldsa`, en Rust `ml-dsa` 0.1.3.
- **4.1**: en la recuperación (`kem-ct-r = null`), el iniciador NO DEBERÍA enviar ningún
  `token-ref`.
- **11.1**: `admin.config.set` admite también `metadata`.
- **11.4**: leer los archivos `.pq` antes de `revocations/`; sin clave, las entradas
  almacenadas quedan sin comprobar y se comprueban en cuanto llega la clave.
- **A.5**: Rust comprueba sellos y revocaciones pq; el almacén de revocaciones aprende la
  clave ML-DSA del authorizer; acceso, revocación y aceptaciones 3 y 3b también en el perfil
  `pq` a través de los tres lenguajes.

### 0.42 → 0.43 (puntos pendientes, parte 1)

- **8.7**: los CALL esperan a los tokens del HELLO (ambos modos, como máximo hasta el
  plazo); los NOTIFY no.
- **A.5**: forma textual de los tokens estricta en Go, vectores `token_text`; vectores de
  revocación reproducibles; implementada la repetición de la evaluación Datalog tras agotarse
  el tiempo.

### 0.41 → 0.42 (Hallazgos del paso 4.4)

- **2**: ticket con forma estricta (base32 como el ID de par, espacios en blanco solo en los
  extremos, CBOR determinista, de 0 a 16 direcciones, `static-ek` solo en `pq`, 1 KB sin
  `static-ek`), tamaños medidos en lugar de «unos 2 KB», código QR en mayúsculas en modo
  alfanumérico y sin `static-ek` (DEBERÍA).
- **Anexo C**: `ticket-payload` con 0 a 16 direcciones.
- **A.5**: resultados de 4.4; corregida la comprobación de Ed25519 en JS (ecuación sin
  cofactor calculada por cuenta propia, clave memorizada); pendiente: texto de token en Go con
  bits de relleno, prueba del código QR en móvil, pruebas inestables en TS.

### 0.40 → 0.41 (Regla de Ed25519 en el código)

- **A.5**: comprobación de torsión para ID de par e ID de Root, `verifyEd25519` en JS
  (registros, revocaciones), nuevos vectores, corpus de fuzzing generado de nuevo; pendiente:
  hacer reproducible el generador de los vectores de revocación. El texto normativo no cambia.

### 0.39 → 0.40 (Hallazgos del paso 4.3)

- **1**: ID de par e ID de Root sin componente de torsión; una sola regla para las firmas
  Ed25519 fuera de Noise y Biscuit (RFC 8032 sin cofactor, `s < L`, codificación
  canónica y, al verificar con cofactor, además R sin componente de torsión).
- **2**: registro de direcciones: forma estricta, `seq` ≤ 2^53−1 y `max(jetzt, letzte + 1)`,
  `ttl` de 1 a 7 días, validez en ms, tamaño con `static-ek` exacto, almacén con
  resultados y desalojo, filtro solo al publicar y al marcar.
- **8.8**: revocaciones según la regla de Ed25519 de 1.
- **Anexo C**: límites para `seq` y `ttl` en el registro.
- **A.5**: resultados de 4.3; pendiente: comprobación de torsión, R en JS, revocaciones en JS.

### 0.38 → 0.39 (Hallazgos del paso 4.2)

- **2**: subconjunto de Multiaddr normativo (códigos, reglas para los valores, varint mínimo,
  como máximo 512 bytes, forma textual canónica según la RFC 5952, formas marcables, Happy
  Eyeballs con desfase de 250 ms y cancelación de los demás intentos).
- **11.1**: dirección del transporte local como `/unix/<pfad>`, named pipe en Windows.
- **A.3**: Multiaddr sin biblioteca, subconjunto propio.
- **A.5**: resultados de 4.2; pendiente: cancelación en JS, migración de los pares a Multiaddr.

### 0.37 → 0.38 (Implementado lo pendiente de 3b.5)

- **A.5**: las conexiones locales sin límites por IP y `admin.seed` local están en el código
  (antes «Aún pendiente»). Sin cambios normativos (9.2 y 11.1 desde 0.35).

### 0.36 → 0.37 (Hallazgos de la aceptación de la fase 3b)

- **11.1**: `admin.roots.remove` con ID de Root no válido: `ERROR 400` antes que 404;
  «Respuestas idénticas» con los campos que necesariamente difieren entre nodos.
- **A.5**: resultados de la aceptación de la fase 3b; pendiente: revocaciones, acceso y
  supresión en todos los nodos, aceptación en el perfil `pq`.

### 0.35 → 0.36 (Hallazgos del paso 3b.6)

- **14.4**: alcance del acceso y la supresión (en la medida en que el nodo tenga los datos; los
  nuevos almacenes DEBEN incorporarse), registro sobre todas las log-keys, el registro de
  auditoría completo se conserva hasta el final del plazo, revocaciones de los tokens
  suprimidos, las conexiones abiertas permanecen; «La supresión no es una revocación».
- **11.1**: ID 55 y 56 para `admin.privacy.*`; resultados según el anexo C.
- **Anexo C**: `privacy-export`, `privacy-delete`, `token-bundle`.
- **Anexo B**: descripciones ahora para 17 métodos de administración.
- **A.5**: resultados de 3b.6; pendiente el acceso en todos los nodos.

### 0.34 → 0.35 (Hallazgos del paso 3b.5)

- **9.2, 11.1**: las conexiones a través del transporte local no cuentan para los límites
  por IP (`connectionsPerIp`, `handshakeRate`); hasta ahora contaban en conjunto como una sola
  dirección, y muchos comandos seguidos fallaban en silencio.
- **11**: cómo la línea de comandos alcanza un nodo (informativo): destino local a partir de
  `node.json`, a través de la red con identidad propia y token; archivo de destino sin
  claves; repetir los handshakes fallidos en silencio (DEBERÍA); valores como JSON y
  `hex:…`.
- **A.5**: resultados de 3b.5; pendiente los límites por IP para conexiones locales y la
  identidad del admin en local.

### 0.33 → 0.34 (Hallazgos del paso 3b.4)

- **7.2**: validación contra un esquema normativa: primera infracción con ruta y motivo, orden
  fijo (tipo, `enum`, `min`/`max`, hijos; claves según W5), motivos; `str` en
  bytes UTF-8; números exactos, NaN; `struct` estricto, `map` sin esquema de claves; `opt`
  en tuplas solo al final; un tipo desconocido nunca encaja.
- **9.3**: orden 404 → 400 (kind) → 403 → 400 (esquema); forma del mensaje; descartar en
  silencio los NOTIFY con argumentos erróneos; «límites estándar sin esquema» sustituido por
  el tamaño de un frame; `input` DEBERÍA comprobarse.
- **11.1**: `$describe` de la API de administración con esquemas (`vectors/schema.json`).
- **Anexo B**: creado `vectors/schema.json`.
- **A.5**: resultados de 3b.4; pendiente `input` y la comprobación de los esquemas al crearlos.

### 0.32 → 0.33 (Hallazgos del paso 3b.3)

- **3**: named pipe como flujo de bytes.
- **8.10**: los pares conectados localmente quedan admitidos de inmediato, sin token y sin plazo.
- **9.2**: las conexiones locales cuentan en los límites por IP como una sola dirección.
- **9.3**: el `ip` del registro de auditoría es `null` en las conexiones locales.
- **11.1**: transporte local normativo: el mismo handshake (el cliente comprueba el ID de par),
  todo permitido, la protección contra la toma de control solo rige a través de la red; acceso
  solo para el usuario (Unix `0600`, Windows lista de acceso con el SID,
  `PIPE_REJECT_REMOTE_CLIENTS`, excepción Node.js); un segundo arranque falla; dirección
  predeterminada; `adresse` `lokal`.
- **11.4**: los nodos de `node.json` escuchan también en local; clave `local` prevista.
- **A.5**: resultados de 3b.3; pendiente el socket Unix y la clave `local`.

### 0.31 → 0.32 (Hallazgos del paso 3b.2)

- **8.10**: un par con solo tokens no válidos ve 502 tras el plazo, no 403.
- **9.2**: repetir una vez la evaluación Datalog que termina por tiempo (DEBERÍA).
- **11.1**: forma y errores de todos los métodos de escritura, ID 40–54 como prescripción;
  los cambios surten efecto de inmediato, un solo escritor a la vez; significado de
  `admin.tokens.*` (tokens propios); claves permitidas de `admin.config.set`, surte efecto tras
  reiniciar; protección contra la toma de control con `adminRemote` en el authorizer. Las
  referencias a la CDDL apuntan al anexo C.
- **11.4**: clave `adminRemote` (por defecto `false`), carpeta `held/`, escritura de
  `node.json` y `access.datalog` por el nodo, `held/` al arrancar.
- **Anexo C**: `group` (antes `gruppe`), `node-config`.
- **A.5**: resultados de 3b.2; `roots/<root-id>.pq` en parte, pendiente la repetición al
  alcanzar el límite de tiempo y `metadata` en `admin.config.*`.

### 0.30 → 0.31 (Hallazgos del paso 3b.1)

- **9.2**: límite para el retraso acumulado de un flujo en vivo de la API de administración
  (1024 items).
- **9.3**: lectura del registro de auditoría desde los archivos diarios, final dañado.
- **11.1**: forma de `admin.status` y `admin.peers` (CDDL `admin-status`,
  `peer-info`), resultado de los flujos, `version` = versión del protocolo, `live`.
- **11.4**: clave `metadata` en `node.json` (por defecto 1).
- **14.1, 14.2**: `admin.peers` muestra direcciones IP; la API de administración solo para
  tokens que nombren sus métodos.
- **Anexo A**: `admin-status`, `peer-info`.
- **A.5**: resultados de 3b.1; `admin.log` lee archivos (hecho), `metadata` pendiente.

### 0.29 → 0.30 (Hallazgos del paso 3b.0)

- **8.10**: el plazo hasta la admisión es configurable (`admissionS`).
- **11.1**: `admin.roots.add` incluye el `root-pq-key` en el perfil `pq`.
- **11.4**: límite `admissionS` (1–60 s, por defecto 10); orden al arrancar (DEBERÍA);
  archivos de Roots eliminados en `revocations/`; claves ML-DSA de los Roots en
  `roots/<root-id>.pq`.
- **A.5**: resultados del paso 3b.0; el acceso desde `node.json` está hecho, el
  almacenamiento de las claves ML-DSA pendiente.

### 0.28 → 0.29 (Aceptación de la fase 3)

- **8.10**: en el nodo, el plazo hasta la admisión se mide desde el final del
  handshake.
- **A.5**: resultados de la aceptación de la fase 3 en el perfil `classic` (ejemplo 8.9, token
  con `!=`, pruebas de seguridad, plazo, conexión caliente +18 bytes); la aceptación en el
  perfil `pq` espera a ML-DSA-65 en Rust, el acceso desde `node.json` a la fase 3b.

### 0.27 → 0.28 (Hallazgos del paso 3.6)

- **9.2**: rate limit del registro de auditoría (100 por segundo, el resto se cuenta).
- **9.3**: formato de las entradas, tipos con `detail`, par e IP; lo que no entra en el registro.
- **11.1**: `since` de `admin.log` en milisegundos.
- **11.4**: carpeta `audit/` con archivos diarios y `keys`.
- **14.3**: BLAKE2s con parámetro de clave; rotación y borrado de la `log-key`;
  notación y acortamiento de las direcciones IP; plazos «anteriores a».
- **CDDL**: `audit-entry`.
- **A.5, anexo B**: resultados del paso 3.6; `vectors/audit.json`; el temporizador diario
  y los archivos diarios dañados siguen pendientes.

### 0.26 → 0.27 (Hallazgos del paso 3.5)

- **7.1**: resultado de `$revocations` (`null` si el Root es desconocido), en el modo cerrado
  solo tras la admisión; códigos de error 400 y 404.
- **8.8**: comprobación estricta de las entradas (DEBE); resultados al incorporarlas; respuesta
  a `since`; consulta por Root, no por conexión; tope por consulta.
- **8.10**: `$revocations` se pospone hasta la admisión; el plazo solo rige hasta
  la admisión; un token revocado da 403, la conexión permanece abierta.
- **9.2**: límite de 10 000 entradas por consulta.
- **11.4**: formato del almacén de revocaciones `revocations/`.
- **CDDL**: nota sobre la codificación del payload.
- **A.5, anexo B**: resultados del paso 3.5; `vectors/revocation.json`; los huecos en
  `seq` siguen pendientes.

### 0.25 → 0.26 (Hallazgos del paso 3.4)

- **7.1**: códigos de error de `$token` y `$present` (400, 404); `$present` responde
  con `null` tras la comprobación.
- **8.7**: al presentar, en último lugar la comprobación del holder (un token de otro par
  no cuenta); como máximo `tokensPerPeer` referencias; el almacén no es
  de confianza.
- **8.10**: nueva comprobación al vencer el plazo; las llamadas pospuestas cuentan para
  los límites y se ejecutan después en orden; `NOTIFY` antes de la admisión se descarta;
  el admitido es el par, no la conexión; el modo rige en ambas direcciones.
- **9.2**: el calentamiento recorre el camino de las llamadas reales.
- **11.4**: formato del almacén de tokens `tokens/`.
- **A.5, anexo B**: resultados del paso 3.4; caso `holder` en el authorizer.

### 0.24 → 0.25 (Hallazgos del paso 3.3)

- **8.2**: notación para v3.0 (`===`, `!($a === $b)`, `{…}`, `or`); la comprobación previa
  verifica todos los campos Protobuf contra una lista de permitidos para v3.0, porque
  biscuit-auth escribe arrays en bloques con versión 3 y Protobuf omite en silencio los campos
  desconocidos.
- **8.3**: tiempo en segundos enteros; correspondencia de los argumentos con `arg` (como máximo
  16, qué valores, qué cadenas); los nombres de método fuera de las reglas no producen facts.
- **8.5**: los tokens rigen por par, no por conexión; caché por (par, método);
  los rechazos debidos a un límite de ejecución nunca se almacenan; un token nuevo vacía la
  caché del par, una revocación la vacía entera.
- **8.6, 12.3**: conjuntos con `{…}` en lugar de `[…]`.
- **8.7**: orden de las comprobaciones al presentar un token.
- **9.2**: el límite de facts se aplica a los facts de los tokens (a la biblioteca se le pasa
  más); el límite de pasos de biscuit-auth DEBE estar desactivado.
- **A.5, anexo B**: resultados del paso 3.3; ML-DSA-65 en Go; nuevo archivo de vectores para
  el authorizer.

### 0.23 → 0.24 (Hallazgos del paso 3.2)

- **1**: referencia al formato del archivo de semilla.
- **7, 8.3**: nombres solo con letras ASCII, cifras y `_ . : / -`, porque las
  clases Unicode de los lenguajes difieren entre sí.
- **8.4**: formato de `access.datalog` (solo `group_right` y `group_prefix`, parser
  propio, texto canónico, como máximo 10 000 facts).
- **8.11**: un nodo en el perfil `pq` rechaza los Roots de `classic` al configurarlos.
- **9.2**: referencia a los nombres y rangos de los límites.
- **11.4** (nuevo): configuración de un nodo (`node.json`): claves, valores predeterminados,
  rangos, comprobación estricta, números, direcciones, archivo de semilla, mensajes de error.
- **A.5, anexo B**: resultados del paso 3.2; nuevos archivos de vectores para Biscuit y
  configuración.

### 0.22 → 0.23 (Hallazgos del paso 3.1)

- **7, 8.3**: caracteres y longitud de los nombres (letras, cifras, `_ . : / -`, como máximo
  128 bytes); quien emite tokens rechaza otros nombres y compone él mismo el texto
  Datalog.
- **8.8**: fijadas las cabeceras COSE para las revocaciones (`{1: -8}`, `{1: -49}` para
  ML-DSA-65, Ed25519 primero); `seq` aumenta estrictamente; recomendación para `until` en las
  herramientas.
- **8.11**: el sello sigue siendo válido tras una restricción.
- **11.2**: `root-pq-key` puede faltar en la forma textual si el receptor la conoce;
  tamaños completados.
- **11.3**: límites para los parámetros KDF al leer; frase de contraseña de al menos 12
  caracteres; archivo con las revocaciones del Root junto al archivo de clave.
- **A.3–A.5**: valores medidos y resultados del paso 3.1; ML-DSA en Go y Rust sigue
  pendiente.

### 0.21 → 0.22 (Hallazgos del paso 3.0)

- **8.2**: la versión de cada bloque se comprueba directamente en el Protobuf, se permite
  exactamente 3. Nueva comprobación previa a la biblioteca (tamaño, bloques, versiones), igual
  en todas las implementaciones; quien emite tokens comprueba el resultado del mismo modo.
- **8.7**: referencia a la comprobación previa.
- **9.2**: fijar siempre de forma explícita los límites de la evaluación Datalog; analizar las
  policies una sola vez y calentar el authorizer al arrancar.
- **A.3**: `biscuit-go` v2.2.3.
- **A.4, A.5**: tamaños de los tokens y resultados del spike; tres puntos pendientes
  resueltos.

### 0.20 → 0.21 (Hallazgos del paso 2.8)

- **5**: agrupar significa: todo lo que se genera antes de que el runtime vuelva a esperar
  entradas, también los items que un handler envía uno tras otro. En JavaScript no basta un
  microtask para ello. Motivo: TS enviaba cada item por separado (100 × `"hi"` =
  100 mensajes, 2401 bytes en lugar de 6 y 709).
- **A.2, A.4**: valor medido de la fase 2 para flujos como base para la fase 6; la fase 6
  recibe pruebas de carga entre lenguajes.
- **A.5**: estado de la comprobación de interop para la fase 2; 429 solo con interruptor de
  prueba; el presupuesto de bytes entre lenguajes no llega hasta la fase 6.

### 0.19 → 0.20 (Hallazgos del paso 2.7)

- **4, 5.4 (W6)**: debido a `pad`, un HELLO no es unívoco; todos los campos anteriores a
  `pad` deben ser canónicos. En lo demás rige: lo que un decodificador acepta, el codificador
  lo codifica en los mismos bytes.
- **A.5**: estado del fuzzing y qué debe asumir una CI bajo Linux.

### 0.18 → 0.19 (Hallazgos del paso 2.6)

- **5.2**: con el mismo iniciador permanece la conexión más reciente. Una conexión en
  desmontaje sigue atendiendo las llamadas entrantes y solo se cierra tras un breve tiempo sin
  tráfico (recomendado 2 s). Aunque ambos lados tengan visiones distintas, se termina en una
  sola conexión. Pool por ID de par con función de marcado de la aplicación, marcar una vez.
- **6.5, 9.2**: el presupuesto de bytes puede estimar el tamaño, se excede como máximo en un
  mensaje, los items de llamadas terminadas dejan de contar; mantener pequeños los búferes de
  transporte; nota para las aplicaciones de que un presupuesto lleno detiene toda la
  conexión.

### 0.17 → 0.18 (Hallazgos del paso 2.5r)

- **6**: línea de Rust en la tabla por lenguaje (`Input`/`Output` con `input_next` y
  `output_send`, `sink_open`, cancelación mediante `drop`).
- **7**: quien no ofrece nada envía el hash del manifiesto vacío; no existe un
  hash nulo. Las bibliotecas lo ponen como valor predeterminado e informan con claridad de un
  hash erróneo.

### 0.16 → 0.17 (Hallazgos del paso 2.5)

- **6**: tabla por lenguaje (llamante, forma del handler, cancelación); Go llama `Request`
  a la llamada entrante; la caída de un handler sale como `ERROR 500` sin texto
  y va al hook; el nivel inferior sigue siendo accesible.

### 0.15 → 0.16 (Hallazgos del paso 2.4)

- **6**: forma de las bibliotecas (informativo): funciones libres `call`, `notify`,
  `source`, `sink`, `duplex`; handlers uniformes `(call)` o bien `(call, in, out)`;
  direccionamiento por nombre o ID; cancelación comprobada antes de cada paso de lectura y de
  envío; hook `onHandlerError`.

### 0.14 → 0.15 (Hallazgos del paso 2.3)

- **6.5**: un `NOTIFY` cuenta como llamada entrante abierta mientras su handler
  se ejecute (DEBE); por encima del límite se sigue descartando en silencio.
- **6.2**: el fin de la conexión cancela los handlers en ejecución, también los de los
  `NOTIFY`. El resultado y el error de un handler NOTIFY nunca se envían, pero DEBERÍAN poder
  notificarse localmente; las llamadas por nombre comprueban el kind localmente.
- **9.2**: los handlers NOTIFY en ejecución mantienen abierta la conexión (idle timeout).

### 0.13 → 0.14 (Hallazgos del paso 2.2)

- **6.3**: «procesado» significa entregado a la aplicación; no se permiten créditos por items
  que solo estén en búfer.
- **6.2**: los items que hayan llegado antes del fin de una llamada DEBERÍAN entregarse aún a
  la aplicación, y solo después el fin o el error.
- **6.5, 9.2**: el presupuesto de bytes de 8 MB por conexión es obligatorio, porque los
  créditos por sí solos permiten hasta 64 MB.
- **6**: cancelación idiomática por lenguaje (`AbortSignal`, `context`, `drop`).
- A.5: estado de la fase 2 (autómata en la conexión, detector de carreras en Windows).

### 0.12 → 0.13 (Hallazgos del paso 2.1)

- **Anexo E**: el llamado tiene ahora también INPUT_CLOSED; `ITEM` después → `ERROR 400`,
  un `DONE` sin bit Input o un segundo `DONE` se ignora. Completados los eventos en CLOSED
  y ABORTING (descartar el resultado tras la cancelación, sin segundo `ERROR`,
  rechazar localmente el envío); `CREDIT` tras 8 items procesados como fila.
- **6.2**: el llamado termina la llamada aunque la entrada siga abierta; su `DONE`
  lleva siempre un resultado (también `null`); todo `ERROR` del llamante, sea cual sea el
  código, se confirma con `ERROR 499`.
- **6.3**: quién tiene créditos y quién cuenta items; nuevos créditos solo para direcciones
  abiertas; los créditos y los items permitidos saturan en 2^53 − 1.
- Anexo B: `vectors/call-states.json` con 35 casos.

### 0.11 → 0.12 (Hallazgos de la fase 1b)

- **Claves estáticas** (4.1): sin `ek-r`, el iniciador no envía `static-ek-i`
  (DEBE; resultan los 9632 bytes del primer contacto). Fijado el contenido de HELLO_R en la
  recuperación (`kem-ct`, `kem-ct-i = null`, `static-ek-r`); `static-ek-r` solo tras
  `kem-ct-r = null`. Marca en la caché de si el responder conoce `ek-i` (DEBERÍA). Como máximo
  dos reconstrucciones por cada petición de conexión (también 9.2). El responder cierra de
  inmediato una conexión de recuperación, sin el tiempo de espera de los handshakes fallidos.
- Anexo C: longitudes de los campos ML-KEM, null en lugar de bstr vacío, campos en la
  recuperación.
- A.4: valores medidos de la fase 1b. A.5: aclarados la encapsulación con aleatoriedad fija en
  los tres lenguajes y `rekey_manually` en `snow`. Anexo B: `vectors/noise-ik-pq.json` con
  cinco casos y el orden de la aleatoriedad de ML-KEM.

### 0.10 → 0.11 (Hallazgos de la fase 1)

- **Valores y codificación** (nuevo 5.4): modelo de valores W1–W8: los números de coma flotante
  de valor entero se codifican como enteros, forma más corta, NaN `f97e00`, claves de map solo
  texto o entero, el decodificador rechaza la codificación no canónica, profundidad 40, campos
  de frame como máximo 2^53 − 1. `float` en los esquemas acepta enteros (7.2). A.3: códec
  propio en lugar de bibliotecas CBOR.
- **HELLO** (4): corregido el tamaño en el perfil `classic` a partir del nivel 1: +138 bytes
  por mensaje, **498 bytes** en lugar de 496 (1.1, 5.3: handshake +276 bytes en `classic`).
  Nivel de metadatos 3 no válido; `HELLO_R` lleva el nivel aplicado, uno menor es un error
  de conexión; un nivel no admitido hace fracasar el handshake; `pad` de bytes nulos; la lista
  y `pad` se distinguen por el tipo. Las llamadas del responder esperan hasta que se habilite
  el envío.
- **Manifiesto** (7): nombres e ID únicos, ordenados estrictamente, nombres no vacíos y sin
  `$`, ID de 8 a 2^53 − 1; nota sobre la ordenación en JS; manifiesto vacío con hash; un
  resultado erróneo de `$manifest` cierra la conexión. `$manifest`/`$describe` con
  argumentos → 400 (7.1).
- **Llamadas** (6): ID del responder a partir de 0; 502 nunca puede enviarse y en el receptor
  cuenta como 500; `message` como máximo 1024 bytes; un resultado demasiado grande o no
  codificable → 500; los llamantes mantienen abiertas como máximo 64 llamadas propias (6.5).
  Sin texto de error interno en 500 (9.3). IPv4 en IPv6 cuenta como IPv4 (9.2).
- **Padding** (5.3): elección fija de los frames `PAD` (uno, o bien uno vacío más el resto),
  los receptores aceptan cualquier reparto.
- A.4: valores medidos de la fase 1, agrupación por lenguaje. Anexos B y C adaptados.

### 0.9 → 0.10

- **Balanceo de carga según el equipamiento** (13.5): los proveedores informan además de su
  equipamiento `hw` (núcleos de CPU y clase de rendimiento, memoria, GPU con VRAM,
  clase de rendimiento e interfaces, conexión), solo en clases amplias sin
  nombres de modelo; `load` recibe `gpu` y `vram`.
- **Necesidades de un método** (7.2, 13.5): `must` (límite estricto), `should` (límite
  flexible), `important` (qué recurso decide, también varios); la forma de 0.8 sigue siendo
  válida y cuenta como `should`.
  Ejemplos según el tipo de par.
- **Selección** (13.5): filtrar según `must`, puntuar según el cuello de botella de los
  recursos importantes, medir la duración real por proveedor y método (sustituye a partir de
  5 mediciones a la estimación), tope para el rendimiento notificado.
- Protección de datos (14.1): el equipamiento como metadato; anexo C adaptado.

### 0.9, adenda 2026-12-20

- Se suprime la medición comparativa con Alligator 1.x (A.2 fase 6, A.4). Solo se mide
  el tráfico de Alligator v2.

### 0.8 → 0.9

- **Protección de datos** (nuevo 14): datos personales en el protocolo, ajustes
  predeterminados (pkarr desactivado, relays solo de una lista), plazos de conservación,
  registros seudónimos con clave rotatoria, acortamiento de las direcciones IP tras 7 días,
  acceso y supresión mediante `admin.privacy.export/delete`, registro de las actividades de
  tratamiento, obligaciones de notificación, transferencias al extranjero. Tiene en cuenta el
  RGPD y la ley suiza de protección de datos.
- Variante de JS en TypeScript sin paso de compilación (anexo A.1).
- Entradas de revocación con `until` (8.8), para que puedan borrarse.
- Sin nombres reales en los tokens (8.3); los registros DEBEN borrarse a los 30 días (9.3);
  obligaciones de notificación en caso de incidente (9.4); lista de relays y ningún registro de
  conexiones en el relay (13.3).

### 0.7 → 0.8

- **Conexiones** (nuevo 13):
  - Gestor de conexiones: establecimiento automático por ID de par (Happy Eyeballs),
    restablecimiento con tiempo de espera creciente, pares permanentes, sin repetición
    automática salvo con `idempotent`.
  - Alcanzabilidad: port mapping, `nat.observed`, `nat.dialback`.
  - Relay con `relay.reserve/connect/accept`; dentro, una conexión Alligator v2 completa.
    Código Multiaddr `alg-relay`.
  - Hole punching sobre TCP con `nat.punch`/`nat.sync`.
  - Balanceo de carga en el llamante para métodos, flujos y `notify`: los proveedores informan
    de CPU libre, memoria y ancho de banda (`load.get`, `load.watch`); el llamante
    elige según el tiempo de espera previsto, las necesidades del método y el caudal medido.
- Añadidos `"idempotent"` y `"needs"` en `$describe` (7.2), el código de error `503` (6.4),
  amenazas (9.1) y límites (9.2).

### 0.6 → 0.7

- **Eliminado Friends** (8.1, 8.3, 8.5, 8.10, 11.1): los derechos solo existen ya a través de
  tokens. Acceso total para los dispositivos propios mediante un token con la clave propia como
  Root (expiración, revocación, sello PQ). Sin token solo se permiten llamadas a través del
  transporte local. Desaparecen la policy `friend`, el fact `friend` y `admin.friends.*`.
- Los ejemplos (8.3, 8.6, 8.9) usan `contacts.` en lugar de `friends.` como prefijo de método.
- **El relay, el NAT traversal y el balanceo de carga** (3, anexo A) pasan a ser componentes
  propios.

### 0.5 → 0.6

- **Esquemas de argumentos** (nuevo 7.2): `$describe` entrega por método esquemas de los
  argumentos, los items y el resultado en un pequeño formato CBOR.
- **Administración** (nuevo 11): API de administración con el prefijo `admin.` que ofrece toda
  implementación; transporte local a través del cual se puede configurar un nodo recién creado;
  lista de Roots y ajustes por defecto solo en local. Formato textual para tokens
  (`alt1…`) y archivo de clave cifrado del Root (Argon2id, XChaCha20-Poly1305).
- **Workflows** (nuevo 12, **opcional y aún no decidido**): conectar métodos de la red como un
  grafo y ofrecerlo como nuevo método `flow.<name>` en un host de flujos; expresiones en CEL;
  flow token con exactamente los derechos necesarios; límites por ejecución.
- Completados el modelo de amenazas (9.1), los límites (9.2), la comparación (10) y los
  anexos A–C.

### 0.4 → 0.5

- **Autenticación PQ de los pares ahora en lugar de en v3** (1, 4.1): clave ML-KEM-768
  estática a partir de la semilla, ID de par de 68 bytes con hash de la clave, tres
  intercambios KEM en el HELLO, caché y recuperación de claves estáticas. Handshake de
  4720 bytes en lugar de 2502 bytes.
- **Roots híbridos** (nuevo 8.11): ID de Root con ML-DSA-65, sello PQ sobre la firma del
  bloque authority, `$token` entrega también el sello y las claves; revocaciones con dos
  firmas (8.8). Desaparece el plan por etapas de 9.6; allí figura ahora qué está protegido
  y de qué manera.
- **Protección de los metadatos** (nuevo 5.3): niveles 0/1/2 con el nivel 1 (padding Padmé)
  como predeterminado, frame `PAD` (6.1), HELLO de tamaño fijo, negociación mediante los bits
  0–1 de `features`, tráfico de cobertura en el nivel 2 con un formato de texto en claro propio.
- **Discovery** (2): ID de mDNS oculto, entrada pkarr cifrada, sin
  direcciones LAN en los registros distribuidos, `static-ek` opcional en registros y tickets,
  recomendada una semilla por red.
- **Fracaso uniforme** del handshake (4), conservación de los registros (9.3), nuevos
  límites (9.2), modelo de amenazas completado (9.1).

### 0.3 → 0.4

- **El perfil `pq` es el predeterminado** (1.1, nuevo 4.1): ML-KEM-768 en los payloads de
  HELLO, claves de transporte mezcladas mediante HKDF a partir del Split de Noise, el hash del
  handshake y el secreto ML-KEM. Sustituye a Noise-HFS. `classic` se mantiene como opción.
- **Nueva sección 9, Seguridad**: modelo de amenazas y no objetivos (9.1), tabla
  de los límites de conexiones, handshakes, bytes, tokens, cachés y registros (9.2),
  prescripciones para las implementaciones con comprobación de argumentos, registro de
  auditoría y cadena de suministro (9.3), caso de incidente (9.4), hora (9.5), computadoras
  cuánticas con plan por etapas para las firmas (9.6). La comparación es ahora la sección 10.
- **Modo cerrado como predeterminado** (nuevo 8.10): solo los pares admitidos reciben
  `$manifest` y `$describe`; en otro caso, desconexión a los 10 s.
- **Registros de direcciones** (2): `seq` como tiempo en ms, expiración `seq/1000 + ttl`, como
  máximo 16 direcciones y 1 KB, `external_aad`; las direcciones ajenas como loopback no se
  marcan. Fijada la correspondencia con pkarr.
- **Revocación** (8.8): `external_aad`, `$revocations` siempre permitido, consulta cada 15 min,
  tokens como máximo de 90 días.
- **Authorizer** (8.5, 8.7): precisada la regla de la caché de decisiones, límites para
  la evaluación, solo se almacenan tokens válidos.
- **Ejemplo de atenuación** (8.6) corregido: los tres checks se excluían mutuamente.
  Notas sobre `!=` y los literales de bytes (8.2).
- **Hora** (8.3, 9.5) y **Friends** (8.1): completados los requisitos.
- **Conexiones duplicadas** (nuevo 5.2), **llamadas mal dirigidas** (6.2),
  **códigos de error para aplicaciones** a partir de 1000 (6.4).
- **Anexo E**: máquina de estados de una llamada.
- **Rust desde el principio** (anexo A): los tres lenguajes en cada fase. Nuevo además en 8.2:
  los tokens con bloques de versión superior a 3 se rechazan en todos los lenguajes.

### 0.2 → 0.3

- **ID de llamada** (6.1, 6.2): un ID solo queda libre cuando el llamante ha recibido `DONE` o
  `ERROR` del llamado. El llamado confirma una cancelación con
  `ERROR 499`. Así se evita que frames rezagados de una llamada cancelada acaben en la
  siguiente llamada con el mismo ID.
- **Errores de conexión** (nuevo 5.1): los errores sin una llamada asociada cierran la
  conexión sin ningún otro mensaje. Código local 502 para las llamadas abiertas.
- **Tamaño de frame y profundidad de anidamiento** (5): un frame cabe en un mensaje de Noise;
  los decodificadores limitan la profundidad. Se recomienda `TCP_NODELAY`.
- **Comprobación de claves** (1, 4): se rechazan las claves no canónicas y las de orden
  pequeño, un resultado DH todo ceros provoca la interrupción. Nota sobre `P`/`−P`.
- **Límite de llamadas abiertas** (nuevo 6.5) con el nuevo código 429.
- **ID reservados** (7.1): 0–7 en lugar de 0–3. Nuevos: `$describe` (4) y `$present` (5).
  Los métodos de aplicación empiezan en 8, `echo` en el ejemplo tiene ahora el ID 8.
- **Bloqueo de envío del responder** (4) hasta el primer mensaje de transporte del iniciador.
- **HELLO**: el primer campo es ahora `features` (campo de bits, 0) en lugar del número de
  versión. Tamaño sin cambios. Corregido el coste del primer `token-ref` a 18 bytes.

## Anexo E: Máquina de estados de una llamada

Normativo. Ambos lados mantienen un estado por cada ID de llamada. A cada estado le
corresponden los créditos para enviar y el número de items que aún se pueden recibir (6.3).
`vectors/call-states.json` comprueba las tablas paso a paso (anexo B).

**Llamante**

| Estado | Evento | Acción | nuevo estado |
|---|---|---|---|
| OPEN | envía `ITEM` (solo con bit Input, Credit > 0) | Credit − 1 | OPEN |
| OPEN | envía `DONE` (solo con bit Input) | entrada cerrada | INPUT_CLOSED |
| OPEN, INPUT_CLOSED | recibe `ITEM` con bit Output | a la aplicación; más de lo permitido → enviar `ERROR 400` | sin cambios o ABORTING |
| OPEN, INPUT_CLOSED | recibe `ITEM` sin bit Output | enviar `ERROR 400` | ABORTING |
| OPEN, INPUT_CLOSED | recibe `CREDIT n` | Credit + n (para una dirección inexistente: ignorar) | sin cambios |
| OPEN, INPUT_CLOSED | recibe `DONE`/`ERROR` | resultado o error a la aplicación, **ID libre**; también con la entrada aún abierta | CLOSED |
| OPEN, INPUT_CLOSED | la aplicación cancela | enviar `ERROR 499` | ABORTING |
| ABORTING | recibe `ITEM`/`CREDIT` | descartar | ABORTING |
| ABORTING | la aplicación vuelve a cancelar | nada | ABORTING |
| ABORTING | recibe `DONE`/`ERROR` | **ID libre** | CLOSED |
| INPUT_CLOSED, ABORTING, CLOSED | la aplicación envía `ITEM` o `DONE` | rechazar localmente | sin cambios |
| cualquiera | la conexión termina | 502 local (no tras una cancelación propia) | CLOSED |

**Llamado**

| Estado | Evento | Acción | nuevo estado |
|---|---|---|---|
| – | recibe `CALL` | comprobar límite (6.5), admisión (8.10) y derechos (8.5), arrancar el handler; rechazado → enviar `ERROR` | OPEN o CLOSED |
| OPEN | recibe `ITEM` con bit Input | comprobar Credit (demasiados → `ERROR 400`, cancelar el handler), al handler | OPEN o CLOSED |
| OPEN | recibe `ITEM` sin bit Input | enviar `ERROR 400`, cancelar el handler | CLOSED |
| OPEN | recibe `DONE` con bit Input | cerrar la entrada, al handler | INPUT_CLOSED |
| OPEN | recibe `DONE` sin bit Input | ignorar | OPEN |
| INPUT_CLOSED | recibe `ITEM` | enviar `ERROR 400`, cancelar el handler | CLOSED |
| INPUT_CLOSED | recibe `DONE` | ignorar | INPUT_CLOSED |
| OPEN, INPUT_CLOSED | recibe `CREDIT n` | Credit + n (para una dirección inexistente: ignorar) | sin cambios |
| OPEN, INPUT_CLOSED | recibe `ERROR` (cualquier código) | cancelar el handler, enviar `ERROR 499` | CLOSED |
| OPEN, INPUT_CLOSED | el handler envía `ITEM` (solo con bit Output, Credit > 0) | Credit − 1 | sin cambios |
| OPEN, INPUT_CLOSED | el handler termina | enviar `DONE` con resultado (también `null`) o bien `ERROR 500` o un código de aplicación | CLOSED |
| OPEN | la aplicación ha procesado 8 items | enviar `CREDIT 8` | OPEN |
| CLOSED | frames para el ID excepto `CALL` | ignorar | CLOSED |
| CLOSED | el handler termina o envía `ITEM` | descartar el resultado o el item | CLOSED |
| cualquiera | la conexión termina | cancelar el handler | CLOSED |
