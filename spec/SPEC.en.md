<!-- Translation of spec/SPEC.md, draft 0.111, git blob bf37452c9f56bb1db8db00e8bddfd41b35706235. The German original applies. To see what changed in it since: git diff bf37452c9f56bb1db8db00e8bddfd41b35706235 HEAD:spec/SPEC.md -->
# Alligator v2 – Protocol Specification (Draft 0.111)

Goal: encrypted peer-to-peer RPC with **minimal traffic**, natively implementable in
Rust, Go and JS/TS without FFI. Successor to Alligator 1.x (secret-handshake +
box-stream + muxrpc + msgpack).

Building blocks:

| Layer         | Choice                                                       |
|---------------|--------------------------------------------------------------|
| Identity      | Ed25519 + static ML-KEM-768 key (profile `pq`), peer ID with multicodec prefix, text form base32 |
| Location      | Multiaddr (binary in the protocol)                           |
| Distribution  | signed address records (COSE_Sign1) with sequence number     |
| Handshake     | Noise `IK` (`Noise_IK_25519_ChaChaPoly_BLAKE2s`); in the default profile `pq` additionally ML-KEM-768 for confidentiality **and** authentication |
| Encoding      | CBOR (RFC 8949) with a fixed value model (5.4), frames as a CBOR sequence (RFC 8742) |
| Call model    | one primitive: arguments, optional input/output stream, result; plus `notify` |
| Rights        | Biscuit tokens (Datalog v3.0), checked locally, cached by hash; hybrid roots with ML-DSA-65 seal |
| Metadata      | padding levels and cover traffic (section 5.3), blinded IDs in discovery |
| Schema        | CDDL (RFC 8610), see Appendix C; argument schemas of the methods in `$describe` (7.2) |
| Administration | admin API, token text format, key file of the root (section 11) |
| Connections   | connection manager, reachability, relay, hole punching, load balancing (section 13) |
| Privacy       | defaults, retention periods, pseudonymous logs, access and erasure (section 14) |
| Workflows     | optional, still open: connect functions as a graph and offer them as a new method (section 12) |
| Security      | threat model, limits and post-quantum protection in section 9 |

The key words MUST, SHOULD and MAY are to be interpreted as described in RFC 2119.
Compatibility with the previous Alligator keys and addresses is **not** a goal.

---

## 1. Identity

- Every node has an Ed25519 key pair. Only the 32-byte seed is stored
  (file permissions `0600`, or in the OS keychain or encrypted with a passphrase; format
  of the seed file in 11.4).
- In profile `pq`, every node additionally has a **static ML-KEM-768 key pair**
  (FIPS 203). It is derived from the same seed, so there remains only one secret:

  ```
  (d ‖ z)  = HKDF(seed, "alligator/2 mlkem", 64 bytes)   ; HKDF as in section 4.1
  (ek, dk) = ML-KEM-768.KeyGen_internal(d, z)
  ```

  More precisely: the HKDF of the Noise specification with HMAC-BLAKE2s, chaining key = seed,
  input = the bytes of the label, two outputs of 32 bytes each (`d`, then `z`).
  Test vectors in `vectors/identity.json`.

  ML-KEM is secure against chosen ciphertexts (IND-CCA2). The static key may therefore
  be reused permanently.
- **Peer ID** (binary), depending on the profile:

  | Profile | Structure | Length |
  |---|---|---|
  | `classic` | `0xED 0x01` (multicodec ed25519-pub) ‖ Ed25519 public key | 34 bytes |
  | `pq` | `0x81 0x80 0xC0 0x01` (varint, multicodec `0x300001`) ‖ Ed25519 public key ‖ BLAKE2s-256(ML-KEM `ek`) | 68 bytes |

  - The code `0x300001` lies in the private-use area of the multicodec table and
    applies permanently.
  - The hash binds the ML-KEM key to the peer ID. Whoever receives a static
    key MUST check it against the hash.
  - Other prefixes MUST be rejected as long as no further scheme is
    specified. The prefix allows a later change of algorithm without
    breaking the protocol.
- A peer ID MUST be rejected if the public key is not canonically encoded
  (`y` ≥ p) or represents a point of small order. With X25519 DH, such keys yield
  a result consisting entirely of zeros. It MUST also be rejected if the
  key has a torsion component (`[L]A ≠ O`, L the order of the base group); this
  likewise applies to root IDs (8.11). A genuinely generated key `a·B` never has one.
- **Ed25519 signatures** outside of Noise and Biscuit (address records 2, revocations
  8.8): verification follows RFC 8032 without cofactor, `[s]B = R + [k]A`. `s` MUST be
  smaller than L, R and A MUST be canonically encoded. An implementation whose
  library only verifies with cofactor (e.g. noble in JS) MUST additionally require that R
  has no torsion component; together with the rule for keys, all then decide
  the same way. R = neutral element is allowed (`vectors/address-record.json`, `parse_valid`).
- Peer IDs are always compared over all bytes, never via the derived
  X25519 key. The mapping Edwards → Montgomery depends only on `y`, so
  `P` and `−P` yield the same X25519 key. Whoever holds the private key for `P`
  can therefore also pose as `−P`. This is harmless, because both IDs can only
  belong to the same owner and tokens are bound to the full peer ID.
- **Text form**: multibase `b` + base32 (RFC 4648, lower case, without padding),
  56 characters (`classic`) or 110 characters (`pq`). Unambiguous regardless of
  upper/lower case. Only the `classic` form fits as a DNS label (≤ 63 characters). The
  protocol does not need that: pkarr uses the Ed25519 key, mDNS a
  blinded ID (section 2). The text form has no checksum: a typo never leads to another node,
  only to an error. About 15 of 16 typos in the Ed25519 part are noticed when reading (rules
  above), one in the hash part when connecting (4.1).
- A node SHOULD use its own seed per network (`appKey`). Otherwise it can be
  recognized across networks.
- The static Noise key is derived from the Ed25519 key
  (like libsodium `crypto_sign_ed25519_*_to_curve25519`):
  - private: `clamp(SHA-512(seed)[0..32])`
  - public: Edwards → Montgomery (`u = (1+y)/(1−y)`)
  Sharing one key for Ed25519 and X25519 is considered secure
  (Thormarker 2021) and is widespread (libsodium, age).
- Node keys are **replaceable**. Lasting trust is attached to the
  root keys of the Biscuit tokens (section 8). A key change means:
  issue a new token and revoke the old one.
- Root keys SHOULD be kept offline or in hardware. In profile `pq`, a
  root additionally has an ML-DSA-65 key (section 8.11). YubiKeys can hold only the
  Ed25519 part; the ML-DSA part is stored encrypted offline or in an HSM with
  ML-DSA. A root that applies to several nodes MUST NOT reside on a node.
  For the emergency case, see section 9.4.

### 1.1 Profiles

| Profile | Handshake | Size of the handshake |
|---|---|---|
| `pq` (**default**) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` + three ML-KEM-768 exchanges in the HELLO payloads (section 4.1) | 4720 bytes (key known), at metadata level 1: 4994 bytes |
| `classic` (option) | `Noise_IK_25519_ChaChaPoly_BLAKE2s` | 222 bytes, at metadata level 1: 498 bytes |

- A network uses exactly one profile. The profile name is in the prologue (section 4),
  so nodes with different profiles cannot establish a connection.
- `pq` protects against quantum computers, and does so as a hybrid: an attacker must break
  both X25519 and ML-KEM.
  - **Confidentiality**, also against later decryption of recorded traffic
    ("harvest now, decrypt later"), with forward secrecy.
  - **Authentication of both peers** via their static ML-KEM keys.
  - **Rights**: roots additionally sign tokens with ML-DSA-65 (section 8.11).
- The extra cost arises only at connection setup. Calls and idle time cost the same
  in both profiles.
- `classic` is intended only for networks whose links are very constrained and whose content
  does not need to remain confidential for years.
- In profile `classic`, everything is classical (Ed25519/X25519).
- Also in profile `pq`, the payload of the 1st message (HELLO_I with the peer ID of the
  initiator) is only classically encrypted. A later quantum computer could
  therefore attribute recorded handshakes to their initiators, but not decrypt the content
  of the connection.

## 2. Addresses and discovery

- Connections are made by **peer ID**. Addresses are replaceable hints as to where a peer
  is currently reachable. A peer may have several addresses (IPv4, IPv6, LAN, relay).
- Addresses are **multiaddrs**: in binary form in the protocol, as text in config and logs.

  ```
  /ip4/203.0.113.7/tcp/4239
  /ip6/2001:db8::7/udp/4239/quic-v1
  /dns/relay.example.net/tcp/443/tls/ws
  ```

- **Multiaddr subset** (normative): in binary, a multiaddr is a sequence of parts consisting of
  `varint(Code)` and value; a value without a fixed length is preceded by `varint(Länge)`. A
  varint is unsigned LEB128, minimally encoded and at most 9 bytes long. A multiaddr
  has at least one part and at most 512 bytes. Unknown codes and names MUST
  be rejected, as must any deviation from the following rules, in the binary as well
  as in the text form:

  | Name | Code | Binary value | Value in text |
  |---|---|---|---|
  | `ip4` | `0x04` | 4 bytes | decimal `a.b.c.d`, without leading zeros |
  | `tcp` | `0x06` | 2 bytes, big endian | 0–65535, decimal, without leading zeros or sign |
  | `ip6` | `0x29` | 16 bytes | IPv6 without zone (`%…`) |
  | `dns`, `dns4`, `dns6` | `0x35`, `0x36`, `0x37` | length + name | DNS name according to LDH: labels of 1–63 characters from letters, digits and `-`, not at the start or end of a label; at most 253 characters in total, no trailing dot |
  | `unix` | `0x0190` | length + path (UTF-8, starts with `/`, at least 2 bytes, no NUL) | the rest of the text from `/`; only as the last part |
  | `alg-relay` | `0x300003` | length + peer ID (valid according to section 1) | text form of the peer ID |
  | `tls` | `0x01c0` | no value | no value; only directly before `ws` (since 0.87) |
  | `ws` | `0x01dd` | no value | no value (3.1, since 0.87) |
  | `http-path` | `0x01e1` | length + path: 1–256 bytes from `A–Z a–z 0–9 - . _ ~ /`, not with `/` at the start or end, no `//`, no segments `.` and `..` | the same path, each `/` as `%2F` (`%2f` also accepted when reading, otherwise no `%`); only directly after `ws` (since 0.87) |

  - **Canonical text form**: text → bytes → text always yields the same form. `ip6` is
    written according to RFC 5952: lower case, leading zeros removed, the longest run of
    at least two zero groups (on a tie the first) as `::`; IPv4-mapped as
    `::ffff:a.b.c.d`, otherwise without embedded IPv4 (`::1.2.3.4` becomes `::102:304`).
    Upper-case letters, written-out zeros and embedded IPv4
    (without leading zeros) are also accepted when reading. The binary form is always what is
    signed and compared.
    `/wss` is read as shorthand for `/tls/ws` and always written as `/tls/ws`;
    the code `wss` (`0x01de`) is unknown in binary (since 0.87).
  - **Order of `tls`, `ws`, `http-path`** (since 0.87): `tls` only directly before `ws`,
    `http-path` only directly after `ws`, `ws` only directly after `tcp` or `tls`, each
    at most once. Violations are invalid, in the binary as well as in the text form.
  - **Dialable** are `<ip4|ip6|dns|dns4|dns6>/tcp/<port>`, `/unix/<pfad>`
    (local transport, 11.1), WebSocket `<ip4|ip6|dns|dns4|dns6>/tcp/<port>/ws` or
    `…/tcp/<port>/tls/ws`, each optionally with `/http-path/<pfad>` (3.1, since 0.87), and
    relay addresses: each of these TCP or WebSocket forms followed by
    `/alg-relay/<peer-id>` (13.3, since 0.74; over WebSocket since 0.87). `dns4` and `dns6`
    resolve only IPv4 or IPv6 respectively. Other forms are readable but are skipped
    when dialing. A browser dials only the WebSocket forms (3.1).
  - **Multiple addresses** (Happy Eyeballs, as in RFC 8305): an initiator tries the
    dialable addresses in their order, relay addresses only after all direct ones.
    Attempt i starts 250 ms after attempt
    i−1, or immediately if all running attempts have failed. The
    first complete handshake with HELLO wins. An address at which a different peer
    answers is a failure (Noise IK checks the static key). The remaining
    attempts SHOULD be canceled; a connection that is nevertheless established
    afterwards MUST be closed. Exception (since 0.108): if a path via a relay wins,
    direct attempts that have already started MAY keep running until their handshake
    deadline. If one succeeds, it is preferred according to 5.2 and the connection via the
    relay is wound down (13.1). The connection manager orders the addresses from its sources
    beforehand and gives direct paths a longer head start over those via a relay (13.1).
  - Implementations do not need a multiaddr library for this. The codes come from
    the multicodec table (`alg-relay` from the private-use range); `unix`
    is compatible with `go-multiaddr`. The vectors are in `vectors/multiaddr.json`.

- **Address record**: every peer publishes its addresses, signed.

  ```
  address-record = COSE_Sign1 (untagged) = [protected, {}, payload, signature]
  protected    = bstr .cbor {1: -8}                       ; alg: EdDSA
  payload      = bstr .cbor [peer-id, seq: uint, [* multiaddr-bytes], ttl: uint, ? static-ek]
  external_aad = "alligator/2 addr"                  ; not transmitted
  signature    = Ed25519(key of peer-id, Sig_structure)   ; RFC 9052 §4.4
  ```

  - A receiver MUST verify the signature with the key from `peer-id` (rule for
    Ed25519 signatures in 1) and accept a record only if `seq` is greater than that
    of the stored record.
  - **Only Ed25519, also in profile `pq`**: A forged record can only steer to a false address
    (DoS). There the handshake fails, because the forger lacks the private ML-KEM key of the
    peer (4.1). A signature with ML-DSA-65 would need, together with the public key, a good
    5 KB and does not fit into a pkarr entry (1000 bytes). See 9.6.
  - **Strict form** (MUST, otherwise the whole record is invalid): without tag 18; protected
    exactly `a1 01 27`; unprotected empty; signature 64 bytes; record and payload
    deterministically encoded (byte-identical when re-encoded, a number as a floating-point
    number is invalid); payload with 4 or 5 elements; `peer-id` valid according to 1; every
    address a valid multiaddr according to the subset above; `static-ek` only in profile `pq`.
  - `seq` is the Unix time of creation in milliseconds, at most 2^53−1. This
    survives restarts without a stored counter. A node takes
    `seq = max(jetzt, letzte eigene seq + 1)`, so that a clock that has been set back does not
    make its records stale. `ttl` is in seconds, 1 to 604 800 (7 days). The
    record is valid up to and including `seq + ttl·1000` (ms); after that, and if `seq` lies
    more than 5 min (300 000 ms) in the future, it MUST be discarded.
  - A record has at most 16 addresses and, without `static-ek`, is at most 1 KB in size:
    its length, with `static-ek` minus 1187 bytes (the `static-ek` as a `bstr`), is
    at most 1024. Larger records MUST be discarded.
  - **Store**: per peer ID the valid record with the highest `seq`. Results when
    adding: `ok`, `known` (exactly this record is stored), `old` (`seq` not
    greater; with equal `seq` the first one stays), `expired`, `future`, `invalid`.
    Expired records are dropped on reading. If the store is full (SHOULD be at most
    10 000 entries), the entry that expires earliest is evicted, on a tie the
    one with the smaller peer ID.
  - A record may contain any valid multiaddr. Filtering happens when publishing
    (see below: LAN addresses only via mDNS) and when dialing other peers' addresses.
  - In profile `pq`, the record MAY contain the static ML-KEM key (`static-ek`,
    1184 bytes). Then fetching the key on first contact is unnecessary
    (section 4.1). The receiver MUST check it against the hash in the peer ID.
  - Records distributed via `$lookup` or pkarr contain only addresses from
    the scope `public` (table below, including relay addresses). LAN addresses (RFC 1918,
    IPv6 ULA, link-local) are announced only via mDNS. That way a record reveals
    nothing about internal networks.
  - The `external_aad` separates these signatures from other signatures of the same
    key (revocations, Biscuit blocks).
- **Address scopes** (normative, vectors `vectors/lookup.json`, 34 cases). The deciding
  factor is the first part of the multiaddr; IPv4-mapped (`::ffff:a.b.c.d`) counts like the
  IPv4 address:

  | Scope | Addresses |
  |---|---|
  | `unspecified` | `0.0.0.0/8`, `::` |
  | `loopback` | `127.0.0.0/8`, `::1`, `localhost` and `*.localhost` (RFC 6761) |
  | `multicast` | from `224.0.0.0` (multicast, `240.0.0.0/4`, broadcast), `ff00::/8` |
  | `lan` | `10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`, `local` and `*.local` |
  | `local` | `unix` |
  | `public` | everything else, including `alg-relay`, `100.64.0.0/10` (CGNAT) and `fec0::/10` |

- **Own record**: its addresses are in `announce` (11.4); without `announce` they are
  the public addresses from `listen`. A node behind NAT or on `0.0.0.0` specifies
  `announce`. `seq = max(jetzt, letzte eigene seq + 1)`, `ttl` SHOULD be 3600 s. The node
  recreates the record when the addresses change and when ¾ of the `ttl` has
  elapsed, and also puts it into its own store. `static-ek` is by default not
  included (1187 bytes more per response; the key comes on first contact, 4.1).
- **Dialing other peers' addresses**: addresses from records that a node has received via
  `$lookup` or pkarr MUST be discarded if they lie in the scopes `loopback`,
  `unspecified`, `multicast` or `local` (`unix` always points to one's own
  machine). Otherwise an attacker could direct nodes at their own local services.
  Connection attempts per destination IP SHOULD be limited (section 9.2).
- **Ticket** (for sharing, e.g. for bootstrap, config or QR codes):
  `"alg1" ‖ base32(CBOR [peer-id, [0*16 multiaddr-bytes], ? static-ek])`.
  - base32 as for the peer ID (RFC 4648, without padding, fill bits zero); it is generated
    in lower case, and case does not matter when reading. Whitespace before and
    after the ticket is ignored, whitespace inside it makes it invalid.
  - **Strict form** (MUST, otherwise the ticket is invalid): deterministic CBOR
    (byte-identical when re-encoded), array with 2 or 3 elements, `peer-id` valid according
    to 1, at most 16 addresses and each a valid multiaddr according to the subset above,
    `static-ek` only in profile `pq` and matching the peer ID. Without `static-ek` the
    CBOR bytes are at most 1024 bytes long (with `static-ek` minus 1187, as for the record).
  - Size (seed 1, one IPv4 and one DNS address): `classic` 115 characters, `pq` 169,
    `pq` with `static-ek` 2 068; the peer ID alone 65 or 120.
  - **QR code**: the ticket SHOULD be encoded in upper-case letters in alphanumeric mode
    (`ALG1`, A–Z, 2–7; 5.5 instead of 8 bits per character) and without `static-ek`. Then
    version 5 or 7 suffices (error correction M); with `static-ek` it would be version 31. The
    receiver fetches the key on first contact (5).
  - If a peer can be found via discovery, the peer ID alone is enough.
- **Invitation** (since 0.81, PLANUNG 68, EL5–EL8, EL14): a ticket without `static-ek` plus
  one-time code, deadline and flags, to be passed on as a QR code or link:
  `"ali1" ‖ base32(CBOR [[peer-id, [0*16 multiaddr-bytes]], code, expires, flags, ? net])`.
  - base32, case and whitespace as for the ticket. The prefix `ali1`
    shows that it contains a secret; a ticket reader rejects `ali1`, an
    invitation reader `alg1`.
  - **Strict form** (MUST): deterministic CBOR, array with 4 or 5 elements; the
    first is the ticket as an array of exactly `peer-id` and at most 16 addresses (according
    to the rules of the ticket, without `static-ek`: the peer ID already binds the key, 4.1);
    `code` exactly 16 bytes; `expires` (Unix time in seconds) and `flags` integers up to
    2^53 − 1; `net` (the `appKey`) 1 to 256 bytes of UTF-8; at most 1024 bytes of CBOR. The
    profile follows from the length of the peer ID. The deadline is checked only by whoever
    redeems the invitation.
  - `flags`: bit 0 `confirm`, bit 1 `mutual`, bit 2 `device`; unknown bits are
    ignored and are preserved on re-encoding.
  - **Size**: tools and libraries MUST generate invitations of at most 300 characters
    (QR version 10, error correction M, alphanumeric mode). Addresses are added in
    the order of the candidates as long as they fit; one that is too long is
    skipped. If the invitation does not fit even without addresses (e.g. because of `net`),
    that is an error, not a truncation. Seed 1: `classic` peer ID only 104 characters, with
    relay 182; `pq` peer ID only 158, with IPv4 172, with relay (relay in profile `pq`) 291.
  - **Link**: an application puts its own prefix in front (`meinchat://invite/ali1…`);
    command and app use `alligator://invite/ali1…`. In an `http(s)` URL, the
    invitation is only in the fragment after `#`, never in the path or the query (those would go
    to the server). When reading: if the text contains `://`, the part after `#` applies,
    otherwise the part after the last `/`; an `http(s)` URL without `#` is invalid. The bare
    text always works.
  - **Code**: 16 bytes from the CSPRNG. The inviter stores only
    `code-hash = BLAKE2s-256(key = code, "alligator/2 invite")`; `id` = the first 8 bytes
    of it as 16 hex characters (lists, audit log).
  - **Comparison number**: `sas = uint32be(BLAKE2s-256(key = code, "alligator/2 invite sas"
    ‖ peer-id-A ‖ peer-id-B)[0..4]) mod 1 000 000` with A the inviter and B the
    redeemer, shown as six digits in two groups (`012 345`).
  - Vectors: `vectors/invite.json`.
- **Invitations on the inviter's side** (since 0.83, PLANUNG 68, EL2, EL4, EL5, EL13, EL18):
  - Only with `invite` in `node.json` (11.4). Then the node has its own
    **invitation root**: seed in `invites/root.seed` next to `node.json` (64 hex characters,
    `0600`, created on the first start with `invite`, never overwritten), from it the root
    as in 8.1. It is not the node's own key. The node trusts it implicitly, but
    only as a root with scope `{"prefixes": [], "groups": invite.groups}`, that is, only over
    these groups (8.12, since 0.96; before that 8.5 from 0.82); it is not in `roots` and not in
    `admin.roots.ls`, and the node accepts its revocations like those of any root (8.8).
    Other nodes register it with `admin.invites.root` and `admin.roots.add`. Without
    `invite` the node does not load the file, but it remains in place.
  - **Creating** (`admin.invites.create`, 11.1): the node checks the inputs, draws
    the code, creates the data record and returns the text; after that the code can no
    longer be retrieved. Addresses: with reachability `private` or `unknown` (13.2) first the
    relays with a held reservation (13.3), then the addresses of its own record, then the
    bound listen addresses except `0.0.0.0` and `::` (since 0.107; a node in the LAN or on
    127.0.0.1 without `announce` otherwise has none), without duplicates, as
    many as fit into 300 characters. `device` also sets `mutual`; with `net` or `device`
    the `appKey` is included.
  - **Data record** `invites/<id>` (`invite-record`, Appendix C): `code-hash`, groups,
    remaining uses, `expires`, `valid-s`, `flags`, `anywhere`, time of creation,
    note and `net` (each `null` if empty) and the redemptions; **never the code**.
    Deterministic CBOR, written via a temporary file and renaming. When
    reading, the strict form applies (byte-identical when re-encoded, types and lengths as in
    Appendix C) and the name MUST be the `id` of the `code-hash`; any other data record is
    ignored. If the invitation is expired or used up and no token of a
    redemption is still valid, the node deletes the data record (at the latest on
    `admin.invites.ls`).
  - **Token** of a redemption (from the invitation root): authority block in this
    order `holder(hex:B);`, per group `group("g");`,
    `check if time($t), $t < jetzt + valid-s;` and, without `anywhere`,
    `check if node(hex:A);` with the peer ID of the inviter. After issuing, the
    pre-check (8.2), in profile `pq` the seal (8.11). The node signs revocations with
    the invitation root itself (8.8, in profile `pq` both signatures).
  - **Redeeming** (since 0.84, PLANUNG EL9–EL12, IE1–IE6): B connects to A (as in D4,
    in profile `pq` on first contact with fetching of the static key, 4.1) and calls
    `$invite [code]` (7.1), even before admission. A checks in this order:
    arguments (`400`), rate limits (9.2, `429`), look up `code-hash` and compare in constant
    time, deadline, uses, confirmation. Every rejection is `ERROR 403` with the
    text `invite`; only the audit log names the reason (9.3). For an invitation with
    `confirm`, A waits for the confirmation (see below). Then A issues the token, deducts one
    use, enters the redemption (peer ID, time, comparison number,
    `until`, token) into the data record and responds `[root-id, token-result]`. Two
    simultaneous redemptions of the same invitation are mutually exclusive. If the same
    peer ID calls again while its redemption is in the data record and has not expired,
    it gets its last token back without a new use, even after the deadline or the last
    use (interrupted connection). The new token immediately counts as presented (8.7):
    A puts it into its store, and B is admitted. While `$invite` is running, the
    admission deadline is suspended (8.10). The code is never in the HELLO.
  - **Accepting** at B (since 0.84, PLANUNG EL16, IE7–IE9; `acceptInvite` /
    `AcceptInvite` / `accept_invite`, `admin.invites.accept`): read the text, compare `net`
    with one's own `appKey`, dial A, `$invite`, then B checks the token itself:
    pre-check (8.2), Ed25519 signature with the key from the root ID, in profile `pq`
    `root-pq-key` against the hash in the root ID and the seal, `holder` = own peer ID.
    B puts it into `held/` with the companion file `held/<token-ref>.root` (11.4). B's
    authorizer does not learn the invitation root: the token permits nothing at B.
    The result states the comparison number and whether A got a counter-token (since 0.85).
  - **Confirmation** (since 0.85, PLANUNG EL14, IC2–IC5): with the bit `confirm`, A waits,
    after checking deadline, uses and `back`, for a human, at most 110 s (that is,
    within the suspended deadline, 8.10). The pending redemption is shown by
    `admin.invites.pending` and the library's hook (`onInvite` / `OnInvite` /
    `on_invite`) with note, peer ID of B, groups and comparison number; B shows the same
    number. The first decision (hook or `admin.invites.confirm`) applies. No, no
    answer or an end of the connection: `ERROR 403` `invite`, audit `declined <id>`,
    no use consumed. After the yes, A rereads the data record and checks deadline and
    uses once more. The same peer ID again needs no confirmation.
  - **Counter-invitation** (since 0.85, PLANUNG EL15, IC1, IC6, IC7): if the invitation has
    the bit `mutual` and B specifies `back-groups` (1 to 4 groups from its own
    `invite.groups`), B uses its invitation root to issue a token for A (these
    groups, `node` = B, 90 days), puts it into a separate data record in `invites/` (bit
    `mutual`, no uses, code never shown) and sends it along as
    `back = [root-id, token-result]`. A checks it like `admin.tokens.put` with root ID
    (holder = A; errors `ERROR 400` `back rejected: <grund>`, without a use) and after
    issuing puts it into `held/` with `.root`. Without the bit, A ignores `back`, and B sends
    none. If redeeming fails, B immediately revokes a newly issued counter-token;
    after success B adds it for A to authorizer and store, A is immediately admitted on the
    connection and may call the groups at B.
  - **Revocation** of a redemption (since 0.84, `admin.invites.revoke`, PLANUNG EL18, IE10):
    per token one entry with the invitation root (`seq` after the highest known,
    `until` of the redemption), immediately into store and authorizer, also for open
    connections; after that the redemption is removed from the data record.
  - **Renewing** (since 0.86, PLANUNG EL17, IR1–IR6): `node.invite.renew [? token-ref]`
    (ID 66, kind 0) exists only on a node with `invite`; every admitted peer may
    call it without a right of its own (like `node.nat.*`, 13.2). A looks for a redemption of
    the caller that has not yet expired (with `token-ref` the one with this token, otherwise
    the due one that ends first), and renews only if at most one third of
    `valid-s` is left: `(until − jetzt) · 3 ≤ valid-s`. Otherwise `ERROR 403` `no
    redemption` (also for tokens of other roots, after revocation and erasure) or `not
    due`; other arguments `ERROR 400` `[? token-ref]`. The new token has the same
    groups and checks and the deadline now + `valid-s`; the redemption keeps the previous
    and the new token (older ones have then expired) and the new `until`, so that a
    revocation hits both. It immediately counts as presented (8.7), audit `invite`
    `renew <id>`, result `[root-id, token-result]`.
  - **Renewing at B** (since 0.86, PLANUNG EL17, IR5, IR6): when accepting, B notes in
    `held/<token-ref>.from` (11.4) from whom and when it got the token. Every 10 minutes
    B renews every such token whose remainder is at most one third of the time it
    had, if a connection to the inviting node is currently open (B does not dial for
    this), at most once per token and hour. B checks the new token as when accepting,
    stores it with `.root` and `.from` and removes the old one. Manually:
    `renewInvites` / `RenewInvites` / `renew_invites`.
  - **Own devices** (since 0.94, PLANUNG EL23, IG1–IG4): every device keeps its
    own invitation root. An invitation with the bit `device` (sets `mutual`, `net`
    and `anywhere`) requires `back` (otherwise `ERROR 400` `device needs back`); B needs
    `invite` itself and always sends a counter-token with all of its own `invite.groups`,
    without `check if node`, 90 days. After success, each enters the root ID of the other
    with its own `invite.groups` as scope into `roots` (like `admin.roots.add`,
    11.1) and remembers the other device in `invites/devices` (11.4). `$invite` and
    `node.invite.renew` append `devices`, the peer IDs of the other own, not
    lost devices (only if there are any); B writes them into `held/<ref>.from`.
    As soon as there are own devices, `anywhere` is the default for new invitations.
  - **Renewing at another device** (since 0.94, PLANUNG EL24, IG5, IG11): if the
    caller has no redemption at L but names `token-ref`, L renews a presented
    token from the root of an own, not lost device, if at most one third of the
    longest deadline (90 days) is left, with **its** root: the groups of the token,
    as far as they are in L's `invite.groups`, `anywhere`, 90 days, in a separate data record. B
    asks the inviting node first, then the other devices from `.from`, each over an
    open connection; another device answers with its root ID.
  - **Joint revocation** (since 0.94, PLANUNG EL24, IG6, IG10): after
    `admin.invites.revoke`, every own, not lost device receives
    `node.devices.revoke [peer-id]` (ID 75) for each revoked peer that is not an own
    device; it revokes all redemptions of this peer (result the number of
    entries). Only own, not lost devices may call it, otherwise `ERROR 403`
    `not an own device`. Notifications go only over open connections (the node does not
    dial for this): immediately, on every new connection and every 10 minutes, at most
    10 s each; success or `4xx` other than `429` ends them, otherwise they remain in
    `invites/devices`. Manually: `syncInvites` / `SyncInvites` / `sync_invites`.
  - **Device lost** (since 0.94, PLANUNG EL25, IG7, IG8): `admin.invites.lost [peer-id]`
    (ID 78) on another device marks it as lost, removes its root from
    `roots` and own tokens of this root from `held/`, revokes all redemptions of the
    device and reports it to the other devices with `node.devices.lost [peer-id]` (ID 76;
    there the same without forwarding the report) and to every own contact with
    `node.invite.gone [peer-id]` (ID 77). A contact accepts the report only if a
    `.from` group (inviting node with `devices`, without `lost`) contains the caller and the
    target, otherwise `ERROR 403` `not a device of your inviting node`; then it revokes
    its redemptions of the target (its counter-token) and enters it in `.from` as `lost`.
    A lost device can no longer report anything afterwards. Limit: a device knows only its
    own contacts.
  - Vectors: `records` and `invalid_records` in `vectors/invite.json`.
- **Network key** for blinded discovery: `k_net = BLAKE2s-256(key =
  "alligator/2 net", UTF-8(appKey))`. It protects only as long as the `appKey` is secret.
- **Discovery** has four sources. The connection manager asks them at the same time (13.1);
  the numbers are not a ranking:
  1. the local address book (cache of the address records),
  2. mDNS in the LAN (only with `mdns`, off by default, 11.4; vectors `vectors/mdns.json`). Instead of the peer ID, a
     **blinded ID** that changes daily is used everywhere:
     `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(Tag)))` with
     `Tag = floor(Unix-Zeit / 86400)` (26 characters, lower case). Outsiders without the
     `appKey` see only random values.
     - **Query**: whoever is looking for `P` sends from any UDP port to
       `224.0.0.251:5353` a message with a random ID and three questions for
       `<bid>._alligator._tcp.local`, type SRV, class IN with QU bit: `bid` of today,
       yesterday and tomorrow (in this order). Without an answer it repeats them after 1 s
       and gives up after 3 s.
     - **Response**: a node answers only a question for its `bid` of today
       (type SRV or ANY, class IN; not responses, opcodes ≠ 0 or `TC`), namely
       by unicast to the sender IP and port (like "legacy unicast", RFC 6762 6.7): same
       ID, flags `0x8400`, the question repeated, one SRV entry with the TCP port and the
       target `<bid>.local` as well as one A/AAAA entry each for it, TTL 10 s, without
       name compression. There are no TXT, PTR or host names and no
       unsolicited announcements: whoever is not already looking for the node sees
       nothing in the LAN. A node SHOULD send at most 20 responses per second.
     - **Addresses** in responses and when reading: without unspecified, multicast and IPv6
       link-local (not dialable without a zone); loopback only if the query or response
       came over loopback; without duplicates, at most 16. With `listen` on `0.0.0.0` or
       `::`, the node states the addresses of its interfaces.
     - **Reading**: messages up to 9000 bytes; name compression only with pointers
       forward in the message; every format error (truncated, trailing bytes, A/AAAA/SRV
       with wrong length, label types 0x40/0x80) discards the whole message. A matching
       one is a response with the same ID, QR, opcode 0, RCODE 0 and an SRV for one of
       the three names; the addresses come from A/AAAA for the SRV target.
     - **Asking sparingly** (since 0.100): a node asks only when it needs a connection and
       has none open (13.1), never in advance and never at metadata level 2. After a search
       without an answer, it does not ask for this peer again for 10 min; after a network
       change (13.1) it does so again immediately.
     - After that the searcher dials the addresses with the peer ID: Noise IK checks the
       key, a forged response costs only one attempt. It fetches the address record
       if needed over the connection (`$lookup`).
  3. pkarr (optional, **off by default**, 14.2; vectors `vectors/pkarr.json`): under
     pkarr, a peer is found by the z-base32-encoded Ed25519 public key from its peer ID
     (52 characters, alphabet `ybndrfg8ejkmcpqxot1uwisza345h769`, fill bits zero).
     - **Packet**: a DNS message (ID 0, flags `0x8400`, without name compression) with
       one TXT entry `_alligator.<z32>`, class IN, TTL 3600 s. Its content is the
       **encrypted** ticket without `static-ek`, with the same addresses as the node's own
       record (only `public`, see above):
       `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, CBOR [peer-id, [* multiaddr]]))` with
       `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)` and a random 12-byte nonce,
       split into character strings of at most 255 bytes. The packet has at most
       1000 bytes.
     - **Signature** as in BEP44: the peer's Ed25519 over
       `"3:seqi" ‖ t ‖ "e1:v" ‖ länge ‖ ":" ‖ paket` (numbers decimal), `t` = Unix time in
       microseconds.
     - **Only self-operated relays** (decided 2026-12-21): a relay belongs to one's own
       network, stores the entries itself and does not pass them on to any other service. For
       worldwide search, the own DHT is intended (phase 4d, A.2).
     - **Relay** (HTTP as in pkarr): `PUT /<z32>` with
       `signatur (64) ‖ uint64be(t) ‖ paket`, response 2xx (409: older than known);
       `GET /<z32>` returns the same payload or 404. The relays are listed in `pkarr` (11.4).
       A node publishes on startup and again after ¾ of the TTL.
     - **Reading** in this order, every error discards the entry: size
       (72 + 12 to 72 + 1000 bytes), signature, time (at most 5 min in the future), DNS
       according to the rules above, TXT `_alligator.<z32>` (class exactly IN, name
       case-insensitive), decryption, ticket (valid, the same peer ID, without
       `static-ek`). The addresses are filtered like other peers' addresses (above); the Noise
       handshake then checks the key, an old entry costs only one attempt.
     - What remains visible is only *that* and *when* this key publishes, and, to
       the relay, the IP addresses of publisher and searcher. At metadata level 2,
       pkarr is switched off.
  4. method `$lookup` at connected peers, relays first (7.1, 13.1).

## 3. Transport framing

- **Byte streams** (TCP, Unix socket, named pipe, QUIC stream): every Noise message
  is preceded by a 2-byte length (uint16, big endian). Max. 65535 bytes.
- **Message transports** (WebSocket, WebTransport with message framing):
  one Noise message per transport message, without a length prefix.

### 3.1 WebSocket

Since 0.87 (PLANUNG, section "WebSocket transport", WS1–WS21). WebSocket (RFC 6455) is
the transport for browsers and for networks that only let HTTP(S) through. Handshake (4),
HELLO, frames, admission and limits are the same as over TCP; nodes listen and
dial, browsers only dial.

- **TLS only where needed**: Noise alone protects confidentiality, integrity and identity;
  `/ws` has no TLS (masking is not encryption). `/tls/ws` wraps TLS around
  Noise and is for these cases: browsers on `https://` pages (mixed content; targets on
  loopback also work with `/ws`), networks that only let TLS on port 443 through,
  TLS-inspecting proxies, and camouflage (5.3). Noise remains there too, because TLS only
  proves a DNS name, not the peer ID, and often already ends at the reverse proxy. A node
  SHOULD offer `/tls/ws` behind a reverse proxy that terminates TLS and passes `/ws`
  on to it.
- **URL**: `ws://` or `wss://`, host from `ip4`, `ip6` (in square brackets) or `dns*`,
  port always written out, path `/` followed by `http-path` (2), without `http-path` `/`.
- **Upgrade** (server): exactly one request per TCP connection: `GET`, `HTTP/1.1`, `Host`,
  `Upgrade: websocket`, `Connection` with `upgrade`, `Sec-WebSocket-Version: 13`,
  `Sec-WebSocket-Key` (16 bytes in Base64), no body; head at most 8 KB and 64 lines.
  Response `101` with `Sec-WebSocket-Accept`. Otherwise a short response that gives no hint
  of Alligator, then close: wrong path or no upgrade `404`, rejected origin
  `403`, otherwise `400`. After the response the server SHOULD keep reading and discarding
  for up to 1 s before it closes (otherwise closing with unread bytes turns into a reset
  and the response is lost; since 0.89). No keep-alive, no pipelining. A listener with
  `http-path` accepts only this path, without `http-path` any path (proxies often rewrite
  paths).
- **No extensions, no subprotocol**: The client offers neither
  `Sec-WebSocket-Extensions` nor `Sec-WebSocket-Protocol`; the server selects none and
  ignores offered ones. Compression gains nothing on ciphertext and would change sizes (5.3).
- **Framing**: one Noise message (including those of the handshake) per binary message
  (opcode 2), 1–65535 bytes, without a length prefix; sent in one frame with FIN. Fragmented
  messages (continuation frames, with control frames in between) up to 65535 bytes are also
  received. Frames from the client are masked with a random key per frame, frames from the
  server are not. Connection errors (5.1): text message, empty or oversized message,
  reserved bits set, unknown opcode, unmasked frame to the server,
  masked frame to the client.
- **Origin**: The server always accepts requests without `Origin` (native clients), requests
  with `Origin` only if it is listed in `ws.origins` (11.4; scheme, host and port exactly) or
  `"*"` is listed there, otherwise `403`. The origin is not access protection (there are no
  cookies; Noise and tokens decide); it keeps foreign websites from directing their
  visitors' browsers at a node.
- **Times and limits**: The upgrade counts towards the duration of the handshake from the
  TCP accept and towards the limits from 9.2. A failed handshake ends as over TCP
  (4): close silently after 0–1 s, without a close frame.
- **Liveness** (4, level 1): TCP keepalive as with TCP, where the implementation holds the
  socket, and WebSocket ping: After 30 s without received bytes a side sends an
  empty ping; if nothing arrives within another 30 s, it closes. Pings are answered with
  pong (payload echoed back, at most 125 bytes); more than 10 pings per second are
  a connection error. The ping passes through reverse proxies and keeps their
  idle timeout from expiring. Browsers cannot send a ping; they answer those of the
  node and rely on `$ping` (level 3) for their own calls. 0 bytes in the
  protocol.
- **Closing** (6.6): Closing the send direction = sending a close frame with code 1000; after
  that only receive until the close frame of the other side arrives (deadline as in 6.6), then
  close TCP. A received close frame is answered with close. Hard close
  and errors: close TCP without a close frame.
- **Backpressure** (6.5): As with TCP, native implementations read only a few messages
  ahead. Browsers cannot pause reading; there only the credits limit the
  amount, and when sending, the browser waits while `bufferedAmount` is above 256 KB.
- **Behind proxies**: If the TCP connection comes from an address in `ws.trustedProxies`
  (11.4), the last entry from `Forwarded: for=` or `X-Forwarded-For` counts as the IP of the
  client (limits 9.2, audit log 9.3, `admin.peers`); otherwise both headers are ignored.
  The client's port is then unknown: `address` in `admin.peers` is only the IP (since
  0.91).
  Such connections count towards the limits from 9.2 only from the request head on, all
  others from the TCP accept on (since 0.89).
  `node.nat.observed` then answers `null` (13.2).
- **TLS when dialing**: Native clients verify the certificate against the
  system's certificate store (so company CAs apply too), name from `dns*`, ALPN
  `http/1.1`; verification cannot be turned off (without a real certificate, `/ws`
  applies). **TLS when listening** (MAY, `ws.tls` in 11.4): at least TLS 1.2, ALPN only
  `http/1.1`; certificate and key are reloaded without a restart after the files have
  changed, checked before every TLS handshake; a pair that cannot (yet) be
  loaded, for instance because only one of the two files has been written, leaves the old
  one in effect (since 0.91). A change means changed content, not a changed
  modification time: copies keep the time of their source, and the time has coarse steps.
- **Proxy when dialing** (MAY): Native clients dial through an HTTP proxy with
  `CONNECT host:port`, for all TCP and WebSocket forms; which proxy is determined by `proxy`
  (11.4). More precisely (since 0.92):
  - With `proxy: null`, `HTTPS_PROXY` applies to TCP and `/tls/ws`, `HTTP_PROXY` to `/ws`,
    each also in lower case (upper case takes precedence). The value is `http://host[:port]` or
    `host[:port]`, port 80 if none is given; anything else (`https://`, user, path) counts
    as no proxy.
  - `NO_PROXY` (lower case too): entries separated by commas or spaces; `*` exempts
    everything, otherwise an IP, a prefix `a.b.c.d/n` or `ip6/n`, or a name
    (`example.com` also with its subdomains, `.example.com` only these), each
    optionally with `:port`; matching is case-insensitive.
  - Loopback (`localhost`, `*.localhost`, 127.0.0.0/8, `::1`) never goes through a proxy.
  - The client sends `CONNECT host:port HTTP/1.1` with `Host` equal to the target; the host
    is given as in the address, a name is not resolved by the client itself. A 2xx response
    opens the tunnel, inside which TLS, upgrade and Noise follow as on a direct connection.
    Any other response, or bytes after the head, are an error that names the status, without
    further waiting; everything counts towards the 10 s of the handshake.
  - No authentication to the proxy. It applies to the connections of the node (`node.dial`,
    relay) and of the admin client of the command and the app (there only the environment),
    not to hole punching and dial-back (13.2).
- **Browser**: dials only `/ws` and `/tls/ws` (also with `alg-relay`), from an
  `https://` page `/ws` only to loopback, and is only ever the initiator. It holds only its own
  peer key and tokens, never a root file, a root key or its
  passphrase; it gets tokens from outside (invitation, backend of the app, by hand). The seed
  is by default kept only in memory (throwaway identity); if an app needs a
  recurring identity, it is stored in IndexedDB, encrypted with a
  non-exportable AES-GCM key from WebCrypto.
  - Closing from the browser (since 0.93): Scripts cannot close TCP without a close frame
    and can only send the codes 1000 and 3000–4999. On errors (text message,
    empty or oversized message) the browser therefore closes with close 1000 or without
    a code; the node treats every close frame as the end of the other side.
  - Backpressure when sending (since 0.93): If `bufferedAmount` is above 256 KB, the
    browser holds back further messages and releases them once the buffer has drained;
    its own end follows the held-back messages. The amount is limited by the
    credits (6.5).
  - Distribution (since 0.93): The library becomes `.js` by stripping the types (A.1);
    the page loads the `@noble/*` packages via an import map.
- Not supported: WebSocket over HTTP/2 (RFC 8441) and HTTP/3 (RFC 9220).

## 4. Handshake (Noise IK)

```
Prologue : "alligator/2" ‖ 0x00 ‖ UTF-8(profile) ‖ 0x00 ‖ UTF-8(appKey)

  <- s                          (initiator knows the peer ID of the target)
  ...
  -> e, es, s, ss   + HELLO_I   (1st message)
  <- e, ee, se      + HELLO_R   (2nd message)
```

- The `appKey` separates networks from each other. A wrong `appKey` or a different profile
  already makes the first message fail.
- After 1 round trip both sides are authenticated, and there is forward secrecy.
- In profile `classic`:
  - `HELLO_I = [features, peer-id, manifest-hash, ? [* token-ref], ? pad]`
  - `HELLO_R = [features, manifest-hash, ? [* token-ref], ? pad]`
- In profile `pq`, ML-KEM data is added (section 4.1).
- `features` is a bit field (uint) for extensions within v2. Unknown bits
  MUST be ignored. An extension applies only if both sides set its bit.
  **Exception: bits 0–1** are the requested metadata level (0–2, section 5.3). The
  value 3 is invalid (handshake fails). Each side applies at least the maximum
  of its own and the requested level. `HELLO_R` carries the **applied** level;
  if the responder reports a lower level than the initiator requests, that is a
  connection error (5.1). If a node does not support the requested level, the
  handshake fails; until level 2 is implemented, a node SHOULD NOT offer it. The bits
  are encrypted and cost no additional byte. Further bits are not
  defined. The protocol version itself is in the prologue: A different version
  already fails at the 1st message.
- **Fixed size from metadata level 1**: The list of `token-ref`s is then mandatory,
  and at the end there is `pad` (bstr). Its length is chosen so that the encoded payload
  is exactly as large as with 8 `token-ref`s and an empty `pad`. This is exactly achievable
  for every number of tokens (0–8). The number of tokens is thus no longer visible.
  `pad` consists of zero bytes; the receiver ignores its content and its exact
  length, but from level 1 on requires the list and `pad`. The list and `pad` can be told
  apart by type (array and bstr respectively), so in level 0 `pad` may also stand alone.
  A HELLO is therefore not unique: Two different byte sequences can carry the same
  content. This is harmless because the HELLO is encrypted and is not hashed
  anywhere. All fields before `pad`, and `pad` itself as a bstr, MUST be canonical (5.4, W6).
- The responder MUST check that `peer-id` is valid (section 1) and that
  `toMontgomery(key)` corresponds to the initiator's static Noise key `rs`.
  Otherwise it aborts the connection. Through IK the initiator is implicitly bound to the
  expected peer ID.
- If a DH operation (`ee`, `es`, `se`, `ss`) yields all zeros, the connection MUST be
  aborted.
- **Uniform failure**: If a handshake fails at the responder, for whatever
  reason (wrong `appKey`, wrong profile, wrong peer ID, invalid key,
  limit reached), it MUST close the connection without a response, after a random
  delay between 0 and 1 s. This way nobody without the `appKey` can test which peer ID
  is behind an address, and the reasons cannot be distinguished.
- The payload of the 1st message is encrypted only against the responder's static key
  (no forward secrecy for it) and can be sent repeatedly
  (replay). It therefore contains only public data. A replay is of no use to an attacker,
  because without the private key they cannot decrypt the response.
- Because of these replays, the responder only knows after the **first valid
  transport message of the initiator** that the initiator is actually live (Noise:
  destination property 4 for message 2, 5 only after that). Until then the responder SHOULD
  NOT send any `CALL`s or `NOTIFY`s of its own; a call by the application SHOULD wait until
  then instead of failing. This costs practically nothing, because the responder only
  fetches tokens at the initiator's first `CALL` anyway.

Size in profile `classic` without tokens: message 1 = 32 + 48 + 55 + 16 = **151 bytes**,
message 2 = 32 + 19 + 16 = **67 bytes**, together with length prefixes **222 bytes**.
The first `token-ref` costs 18 additional bytes (array header + 17 bytes), each further one
17 bytes. From metadata level 1 on, every message is 138 bytes larger (array head, space
for 8 `token-ref`s and an empty `pad`: 1 + 136 + 1 bytes): HELLO_I = 193 bytes, HELLO_R =
157 bytes, together **498 bytes**, independent of the number of tokens. (In profile `pq`
the list is always present; there it is 137 bytes per message, 4.1.)

An **XX fallback** (peer ID of the target unknown) is planned for a later version.

### 4.1 Profile `pq`: hybrid confidentiality and authentication with ML-KEM-768

In profile `pq` the same Noise IK handshake runs. In addition, both sides perform
**three** key exchanges with ML-KEM-768 (FIPS 203) in the HELLO payloads: an
ephemeral one for forward secrecy and one each to the static key of each side
(section 1) for authentication.

```
HELLO_I = [features, peer-id, manifest-hash, [* token-ref],
           kem-ek,              ; ephemeral key of the initiator, 1184 bytes
           kem-ct-r / null,     ; encaps to the static key of the responder, 1088 bytes
           static-ek-i / null,  ; static key of the initiator, 1184 bytes, only if needed
           ? pad]               ; from metadata level 1 (section 4)
HELLO_R = [features, manifest-hash, [* token-ref],
           kem-ct,              ; answer to kem-ek, 1088 bytes
           kem-ct-i / null,     ; encaps to the static key of the initiator, 1088 bytes
           static-ek-r / null,  ; static key of the responder, only if needed
           ? pad]
```

**Procedure**

- The initiator generates a new ephemeral key pair `(dk-e, kem-ek)` for
  **every connection**. If it knows the responder's static key `ek-r`, it computes
  `(ss-r, kem-ct-r) = Encaps(ek-r)`.
- The responder MUST check `kem-ek` (and `static-ek-i`, if present) according to FIPS 203
  (length and modulus check), and `static-ek-i` against the hash in the initiator's peer ID.
  Otherwise it aborts. It computes `(ss-e, kem-ct) = Encaps(kem-ek)`, `ss-r = Decaps(dk-r,
  kem-ct-r)` and, if it knows `ek-i`, `(ss-i, kem-ct-i) = Encaps(ek-i)`.
- The initiator computes `ss-e = Decaps(dk-e, kem-ct)` and `ss-i = Decaps(dk-i,
  kem-ct-i)` and deletes `dk-e` immediately.
- After that the transport keys are derived anew:

  ```
  (k1, k2)   = keys of the two CipherStates from Noise Split()   ; k1: initiator → responder
  h          = handshake hash of Noise
  (k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i, 2)
  ```

  `HKDF` is the function from the Noise specification (section 4.3) with BLAKE2s, `h`
  takes the role of the chaining key. Both transport CipherStates are reinitialized with
  `k1'` and `k2'` respectively and nonce 0. `k1`, `k2` and all `ss` are deleted.

**Caching and fetching static keys**

- Static keys are cached by peer ID after they have been checked against the hash in the
  peer ID (limit in section 9.2). They come from this cache, from
  address records or from tickets (section 2).
- The initiator sends `static-ek-i` if it knows `ek-r` and assumes that the
  responder does not know `ek-i` (e.g. at first contact), otherwise `null`. If it does not
  know `ek-r`, it MUST send `static-ek-i = null`: The connection then serves only for
  fetching, and the key would only be used in the next one.
- The initiator SHOULD remember in the cache whether the responder knows `ek-i`:
  known after a connection in which `kem-ct-i` was set; unknown after
  `kem-ct-i = null`. A mistake only costs a reconnect.
- **The initiator does not know `ek-r`** (fetch): It sends `kem-ct-r = null`. The
  responder answers with `kem-ct` as usual, `kem-ct-i = null` and `static-ek-r`, and
  then closes the connection. The initiator checks the key against the peer ID
  and according to FIPS 203, stores it and establishes the connection anew. If the key does not
  match, the peer ID is wrong (e.g. mistyped): the initiator does not establish the connection
  anew and SHOULD report this to the application as an error of its own, not as “unreachable”.
- **The responder does not know `ek-i`** and has not received it: It answers with
  `kem-ct-i = null` and `static-ek-r = null` and closes the connection. The initiator
  reconnects and sends `static-ek-i` in doing so.
- `static-ek-r` may only be present if `kem-ct-r` was `null`; otherwise HELLO_R is a
  connection error (5.1).
- Frames MUST NOT be sent over a connection in which a `kem-ct-r` or `kem-ct-i` was
  `null`. It serves only for fetching the key. When fetching
  (`kem-ct-r = null`) the initiator SHOULD therefore send no `token-ref`s (17 bytes per
  token saved). The responder closes
  it directly after HELLO_R; the random delay from section 4 applies only to
  failed handshakes.
- Per connection request the initiator reconnects at most **twice** (fetch of
  `ek-r`, then `static-ek-i`). If the responder demands yet another reconnect after that,
  this is a connection error (5.1).

**Security**

- **Responder authenticated**: The transport keys depend on `ss-r`, and `ss-r` is
  known only to whoever has the responder's private static key. What the initiator
  sends can only be read by the genuine responder. Every message that the initiator
  can decrypt comes from the genuine responder.
- **Initiator authenticated**: Likewise via `ss-i`. The responder knows this as soon as the
  first transport message of the initiator is valid. According to section 4 it may only
  react from exactly that point anyway. So no additional round trip is added.
- **Hybrid**: An attacker has to break X25519 (Noise) *and* ML-KEM-768 in order to
  impersonate a side or to eavesdrop. A quantum computer alone is not enough, nor is a
  weakness in ML-KEM alone.
- **Forward secrecy** also against quantum computers via `ss-e`: If a static key
  becomes known later, recorded traffic remains protected.
- All KEM data is in the encrypted payloads and is bound to the handshake via `h`.
  A replay of message 1 achieves nothing, because `dk-e` and `dk-i`
  are known only to the genuine initiator.
- The rules from section 4 apply unchanged, including the send block on the responder.

**Size** (without tokens, metadata level 0; level 1 adds 137 bytes per message)

| Case | Message 1 | Message 2 | Total |
|---|---|---|---|
| Both static keys known (normal case) | 2465 | 2251 | **4720 bytes** |
| First contact, `ek-r` from record/ticket, `static-ek-i` sent along | 3651 | 2251 | **5906 bytes** |
| First contact without `ek-r`: fetch and reconnect (2 RTT more) | | | **9632 bytes** |

**Why this way**: Noise-HFS is not available in the common libraries (Go
`flynn/noise`) or only with the old Kyber (Rust `snow`). This solution works
with every Noise library that exposes the Split keys and `h`. The classical
part of the hybrid already comes from Noise, so a separate hybrid KEM such as
X-Wing is not needed. Authentication via KEM is considerably cheaper than via
signatures (with ML-DSA-44 on both sides it would be ~7.4 KB, with ML-DSA-65 ~9.2 KB)
and requires no PQ signatures for peers.

## 5. Data phase

- The plaintext of every Noise transport message is a **CBOR sequence** of one
  or more frames (max. 65519 bytes of plaintext).
- A frame MUST fit completely into one Noise message. It must not be spread over several
  messages (exception: metadata level 2, section 5.3). A single value is thus limited to
  just under 64 KB. Larger data is transferred in parts over a stream (kind 1 to 3).
- Values and their encoding are defined in section 5.4. A decoder MUST limit the
  nesting depth of CBOR (at least 32 levels MUST be supported,
  more deeply nested frames MAY be treated as a connection error).
- Byte-stream transports SHOULD disable Nagle (`TCP_NODELAY`). The batching in the
  protocol takes over its task.
- Implementations SHOULD batch frames that arise before the runtime waits for input
  again (in the same pass of the event loop, or before the next
  write). A whole burst then costs only 18 bytes once
  (2 bytes length + 16 bytes MAC). This expressly also applies to items that a handler
  sends one after another, each time only waiting for the send: As long as there are
  credits and nothing arrives from the network, they go out together. In JavaScript a
  microtask is not enough for this (there are only microtasks between two `await`s); the
  queue is flushed e.g. with `setImmediate`.
- There is **no keepalive or ping in the protocol**. Liveness comes from the
  transport (TCP/QUIC keepalive, idle timeout). Idling produces 0 bytes.
  Connections SHOULD be closed after an idle timeout and established again when
  needed; before that, `$goaway` (reason 1, 6.6) goes out once. Only the connections to
  relays with a reservation (13.3) and to permanent peers (13.1) are kept open.
- **Liveness in three levels** (since 0.70; PLANUNG 66):
  1. Every transport MUST detect a dead peer within about 60 s, in
     its own way and without bytes in the protocol: TCP with keepalive on both sides (after
     30 s of silence, 3 probes at intervals of 10 s; where the number of probes cannot be
     set, shorter intervals, e.g. on Windows 10 probes every 3 s), QUIC with its
     idle timeout, WebSocket with ping/pong (3.1); the local transport needs nothing.
  2. Per-call deadlines at the callee, independent of the transport (9.2):
     - **Maximum duration**: Calls (kind 0) and NOTIFY handlers end after
       `limits.handlerTimeoutS` (default 300 s, 0 = never). The node cancels the handler
       and sends `ERROR 504` (for NOTIFY nothing; only the hook learns of it). Streams
       (kind 1–3) have no total duration, because they are allowed to run for a long time
       (`node.load.watch`, a terminal over duplex). `"timeoutS"` in `$describe` (7.2)
       replaces the default per method for every kind (0 = never).
     - **Blocked sending**: If the callee waits longer than the method's
       `timeoutS` for credits while sending an item, the call ends with `ERROR 504`. Only
       with `timeoutS`, not with the default: A reader that gives no credits is pausing
       (video, download), and that may take arbitrarily long.
  3. Signs of life only with open calls: If a side has open calls (its own or
     incoming ones) and has received nothing for 30 s, it calls `$ping` (ID 6), at most
     one at a time. Any response counts, including `ERROR` (e.g. `429`). If none arrives for
     30 s, the connection is considered lost: it closes, all calls end locally with `502`.
     The ping does not occupy a slot among the side's own open calls (6.5), otherwise
     quiet streams could hold it up. `$ping` is always answered, even before admission
     (8.10) and without a rights check; after the answering side's own `$goaway` the answer
     is `ERROR 421` (6.6), which is a sign of life too. When idle it stays at 0 bytes. This covers
     relays (13.3; the keepalive there only reaches as far as the relay) and hung programs
     whose machine still answers keepalives. A paused but live reader
     answers the ping; so the pause remains allowed. An open `node.conn.hold`
     (13.1) does not count here: it triggers no `$ping`, so that a held connection stays at
     0 bytes when idle (since 0.102).

### 5.1 Connection errors

Some errors cannot be attributed to any call. In these cases the connection MUST be
closed **without any further message**:

- MAC error when decrypting a Noise message,
- length prefix or message larger than allowed,
- invalid CBOR, unknown frame type, or a frame that does not conform to Appendix C,
- exceeded nesting depth,
- `CALL` with an ID that is still active at the receiver, or with the wrong parity
  (section 6.1).

`ERROR 400` applies only to errors within a call. When a connection ends, all
open calls end **locally** with code 502 (section 6.4). This code is never
sent.

### 5.2 Duplicate connections

If several connections exist between two peers (e.g. because both dialed each other at the
same time, or because a direct path succeeds later), one of them is **preferred**. New
calls only go over it, the others are wound down. Both sides determine it without
consulting each other, by these rules in order:

1. A direct connection takes precedence over one via a relay (13.3). Both sides know whether
   their connection runs via a relay.
2. Otherwise the connection whose initiator has the bytewise smaller peer ID takes
   precedence.
3. If both have the same initiator (e.g. a reconnect after a network change), the newer one
   takes precedence.

- A connection on which one side has already said `$goaway` (6.6) is never the preferred
  one.
- Connections over the local transport (11.1) are outside this rule: They are not wound down
  and displace no other one. One of them is preferred only if there is none over the
  network.
- **Winding down** (since 0.111): The side sends `$goaway` (6.6), with reason 4 if a
  connection via a relay gives way to a direct one, otherwise with reason 2. Running calls
  end normally. Once both sides have said `$goaway` and no call is open any more, the
  connection closes immediately; if no `$goaway` comes from the other side, only after 2 s
  without open calls and without traffic.
- The other side can still call over the losing connection before it has read the
  `$goaway`. This call gets `ERROR 421`, its handler did not run (6.4). It may be retried on
  the preferred connection; `nodeCall` does this by itself (13.1).
- **Note**: If a program opens two connections to the same node with the same key (e.g. the
  app and the command with the same identity), the node winds down one of them. New calls on
  it end with `421`; whoever manages connections themselves then calls over the other one.
- If, as an exception, the two sides regard different connections as preferred (e.g. two
  almost simultaneous ones from the same initiator), each can wind down the other one. Then
  a new one is created the next time one is needed, for permanent peers immediately (13.1).
- How a peer is reached is governed by the connection manager (13.1). A pool without it is
  given a dial function by the application for this. Concurrent requests to the same peer
  SHOULD dial only once.

### 5.3 Protection of metadata

Even when encrypted, the size and timing of messages reveal a lot: `echo("hi")` is,
without protection, always exactly 26 bytes long. A network therefore chooses a **metadata
level**. It is negotiated in the HELLO (section 4, `features` bits 0–1).

| Level | Name | Protection | Cost |
|---|---|---|---|
| 0 | off | none | none |
| 1 | **Padding** (**default**) | sizes are rounded, HELLO has a fixed size | small messages 26 → 82 bytes; from ~100 bytes at most +11.6%, mostly 1–3%; handshake +276 bytes (`classic`) or +274 bytes (`pq`); idle still 0 bytes |
| 2 | **Constant** | additionally timing, volume and activity | cover traffic as long as the connection is open, e.g. 10.2 KB/s ≈ 900 MB/day per direction at 1024 bytes every 100 ms |

**Padding frame**: `PAD = [6, bytes]` (section 6.1). The receiver ignores it
in every level.

**Level 1**: Every Noise transport message is filled up with one or two `PAD` frames to
the target size `Z` (L = length of the other frames in plaintext):

```
Padmé(n): E = floor(log2 n); S = floor(log2 E) + 1; m = 2^(E − S) − 1
          return (n + m) & ~m
Z = min(65519, max(64, Padmé(L + 3)))
```

If `Z − L` is less than 3 (only just below the maximum size), the padding is omitted.
Padmé leaks at most O(log log L) bits through the length (Nikitin et al., 2019). Two
`PAD` frames are allowed because, due to the CBOR length fields, some sizes cannot be
hit exactly with a single one (`Z − L` = 27 or 260). The sender SHOULD use a
single `PAD` if it fits exactly, otherwise first an empty one (3 bytes) and
then one with the rest; the content is zero bytes. Receivers accept any
split and any content. The `PAD` frames are at the end of the message.

**Level 2**: Each side sends exactly one Noise message with `S` bytes of
plaintext at a fixed interval `T`, even without data. Frames wait for the next tick. In
this level the plaintext has its own format:

```
plaintext = uint16be(n) ‖ n bytes of frame data ‖ (S − 2 − n) zero bytes
```

The frame data of all messages of one direction together form **one** CBOR sequence.
Here a frame may extend over several messages; the byte budget (9.2)
also applies to frames that are still incomplete. `PAD` frames are not needed.

- Default values: `S = 1024`, `T = 100 ms`. A network MAY define other values. All
  nodes of a network MUST use the same values.
- **Strict** (default): at most one message per tick; throughput is limited to `S/T`.
  **With bursts** (configurable): further messages of size `S` in the same
  tick are allowed. The volume of large transfers is then visible.
- Connections to configured peers stay open permanently (no idle timeout),
  so that setup and teardown do not reveal activity.
- pkarr is turned off (section 2).

**Camouflage** (independent of the level): Over `/tls/ws` on port 443 (3.1) a
connection looks like normal HTTPS. Otherwise the protocol is recognizable by the handshake
sizes. TLS is added to Noise here; this double encryption exists only
where TLS is needed (3.1).

**What remains visible**: who talks to whom at the IP level (only relays or an
anonymization network such as Tor hide this), the address of a responder and thus
practically its identity, and in level 1 the first contact (`static-ek-i` is then in the
HELLO).

### 5.4 Values and encoding

All CBOR data of the protocol (frames, HELLO, manifest, records, results) uses
the same **value model**. It ensures that JS (only `number`) and Go/Rust (separate
integers and floating-point numbers) encode the same value identically; otherwise hashes and
byte counts do not match.

| Rule | Content |
|---|---|
| W1 Values | `null`, `false`, `true`, integer, floating-point number, bytes, text (UTF-8), array, map. No tags, no `undefined`, no other simple values. |
| W2 Integers | −2^63 to 2^64 − 1, always in the shortest form. |
| W3 Floating point | Integral values within the integer range are encoded as an **integer** (1.0 → `01`). `-0` remains floating point. Otherwise the shortest form (16, 32 or 64 bit) that preserves the value exactly; NaN always `f97e00`. |
| W4 Lengths | Only definite lengths in the shortest form; no indefinite lengths. |
| W5 Maps | Keys only text or integer, unique, sorted bytewise by their encoding (RFC 8949 §4.2.1). |
| W6 Decoder | Rejects everything else, including non-canonical encoding (e.g. by re-encoding and comparing). Any error in frames is a connection error (5.1). Whatever a decoder accepts, the encoder encodes back into exactly the same bytes; the only exception is the content of `pad` in the HELLO (4). |
| W7 Depth | The frame array counts as level 1. Implementations SHOULD support 40 levels (at least 32 are a MUST). |
| W8 Frame fields | `id`, `method`, `code` and `n` are at most 2^53 − 1, so that JS represents them exactly as `number`. Larger values are a connection error. |

Consequence for schemas (7.2): A value of type `float` can arrive as an integer.

## 6. Call model: one primitive instead of four types

muxrpc has `async`, `source`, `sink` and `duplex` as separate wire types. Here there is
**a single structure: the call**. It consists of

1. arguments,
2. optionally an **input stream** (caller → callee),
3. optionally an **output stream** (callee → caller),
4. a **final result** or an **error**.

Which parts a call has is determined by the method in the manifest (`kind`, bit field).
The wire format is the same for all kinds:

| kind | Bits            | muxrpc equivalent | Meaning                                  |
|------|-----------------|-------------------|------------------------------------------|
| 0    | –               | async             | arguments → result                       |
| 1    | input           | sink              | arguments + input stream → result        |
| 2    | output          | source            | arguments → output stream + result       |
| 3    | input\|output   | duplex            | both                                     |
| 4    | notify          | –                 | arguments, **no response, no ID**        |

Compared with muxrpc, the following is added:
- **a final result for streams too** (e.g. an upload that delivers a checksum at the end,
  or progress messages with a result at the close),
- **`notify`** for calls without a response (fire-and-forget), the cheapest message,
- **separate handling of cancellation and end**: `DONE` ends regularly, `ERROR` cancels
  (in both directions, also by the caller),
- **flow control per call** with credits.

In the languages this is mapped idiomatically: async iterators in JS, iterators or
channels in Go, `Stream` in Rust. Cancellation by the application is triggered just as
idiomatically: `AbortSignal` in JS, `context` in Go, dropping (`drop`) in Rust.
In Rust a cancelled handler ends by having its future dropped; cleanup there is only
possible via `Drop`.

**Shape of the libraries** (informative, the same in all three languages):

| | Caller | Callee (handler) |
|---|---|---|
| kind 0 | `call(conn, methode, args)` → result | `(call) → Ergebnis` |
| kind 4 | `notify(conn, methode, args)`, no response | `(call)`, result discarded |
| kind 2 | `source(conn, methode, args)` → items plus result | `(call, in, out) → Ergebnis`, `in` is empty |
| kind 1 | `sink(conn, methode, args, items)` → result | `(call, in, out) → Ergebnis`, `out` accepts nothing |
| kind 3 | `duplex(conn, methode, args)` → send, close, items, result | `(call, in, out) → Ergebnis` |

- They are free functions on the connection, not methods of an object.
- `methode` is the name or the ID. Via the name, the library checks the kind
  (6.2) and rejects a wrong call locally with 400, without sending.
- `in` reads the input up to its `DONE`; `out` sends items and waits when there is no credit
  (6.3). The handler's result goes out as `DONE`, an error as `ERROR`.
- Your own cancellation (signal, `cancel`, end of a loop, `drop`) sends `ERROR 499`.
  Reading and sending check for cancellation before every step; buffered items no longer
  reach the application afterwards. The result of a cancelled call is the cancellation.
- Items of a call can be read only once. A result that nobody collects produces no
  warning.
- Errors that do not go to the remote side (NOTIFY handlers, everything that goes out as
  `ERROR 500`) are reported by a hook `onHandlerError(methode, fehler)` for logging.
  A crash of the handler (exception, `panic`) goes out as `ERROR 500` without text and
  to the hook.
- The lower level (call via the ID, opening a stream, sending or reading a single item)
  remains accessible for tools and tests.

Per language:

| | Caller | Handler for streams | Cancellation |
|---|---|---|---|
| TS | `call(conn, "add", [1, 2])`, `source(…)` is async iterable with `.result`, `sink(…, iterable)`, `duplex(…)` with `send`/`close` | `(call, input, output, signal)` | `AbortSignal`, `cancel()`, `break` |
| Go | `Call(ctx, conn, "add", 1, 2)`; `Source`/`Duplex` return a stream, read with `Items(ctx, s)` (`iter.Seq2`), result with `StreamResult`; `Sink(ctx, conn, m, args, iter.Seq)` | `(ctx, req, in, out)` | `ctx`, `break` |
| Rust | `call(&conn, "add", args)`; `source`/`duplex` return a stream, read with `stream_recv`, result with `stream_result`; `sink(…, IntoIterator)` or `sink_open` for inputs that are produced bit by bit | `(call, input, output)` with `input_next` and `output_send` | `drop` |

- The incoming call is named `Call` in TS and Rust, and `Request` in Go, because there the
  function `Call` needs the name. In Rust the handler's input and output are named
  `Input` and `Output`, because `send` and `recv` are taken by the transport there.
- Methods are passed as name or ID (TS `string | number`, Go type parameter
  `string | int | uint64`, Rust an enum or `impl Into`).

### 6.1 Frames

```
NOTIFY = [0, method, args]
CALL   = [1, id, method, args]
ITEM   = [2, id, value]
DONE   = [3, id, ? result]
ERROR  = [4, id, code, ? message]
CREDIT = [5, id, n]
PAD    = [6, bytes]          ; is ignored (section 5.3)
```

- `method` is the numeric method ID from the callee's manifest.
  IDs < 24 cost 1 byte.
- `args` is always a CBOR array.
- The `id` is assigned by the caller. **The initiator uses odd IDs, the responder even
  IDs** (including 0). This way each side attributes every frame unambiguously.
- `id`, `method`, `code` and `n` are at most 2^53 − 1 (5.4); larger values are a
  connection error.
- The caller releases an ID only once it has **received** `DONE` or `ERROR` for this call
  from the callee. Only then may it assign it again. An `ERROR` of its own
  (cancellation) does not release the ID. The caller SHOULD preferably reuse free small
  IDs so that they cost 1 byte.

### 6.2 Course of a call

- The caller sends `CALL`.
  - If the method has **no** input bit, the direction caller → callee is thereby
    closed.
  - With the input bit, the caller sends `ITEM`s and half-closes its direction with `DONE`
    (without result).
- If the output bit is set, the callee sends `ITEM`s and ends the **whole call** with
  `DONE` (with result) or `ERROR`, even if the input is still open. `ITEM`s from the
  caller that arrive afterwards are discarded; the caller sends no more.
- The callee's `DONE` MUST carry a result, if need be `null`. A `DONE` from the callee
  without a result counts for the caller as the result `null`.
- `ERROR` from **either side** ends the call. A cancellation by the caller is `ERROR`
  with code 499.
- If the callee receives an `ERROR` from the caller for a call that it has not yet ended,
  it MUST answer with `ERROR 499`, regardless of which code the caller's `ERROR` carries
  (e.g. 400 after a credit violation). This way the caller receives exactly one final
  `DONE` or `ERROR` in every case and can then safely assign the ID again (section 6.1).
  Frames from the callee that arrive before this response are discarded by the caller.
- Frames for unknown or ended IDs are ignored, with the exception of `CALL`
  (section 5.1).
- If a call ends while the receiver still holds `ITEM`s that the application has not
  collected, it SHOULD hand them over first and then report the end or the error.
  An error therefore discards no items that have already arrived. Its own cancellation
  discards them.
- A `NOTIFY` to a method with kind ≠ 4 is silently discarded. A `CALL` to a method with
  kind 4 is answered with `ERROR 400`.
- A `NOTIFY` has no response, not even for a wrong address, missing permission or an error
  of the handler. The handler's result and errors MUST NOT be sent; a library SHOULD be
  able to report them locally (e.g. via a hook for logging). If an application calls a
  method by its name, the library SHOULD check the kind from the manifest and reject a
  wrong call locally, without sending.
- If the connection ends, running handlers SHOULD be cancelled, including those of
  `NOTIFY`s.
- If a result does not fit into one message (section 5) or cannot be encoded according to
  5.4, the callee sends `ERROR 500`. Large data goes over streams.
- The exact state machine of both sides is given in Appendix E.

Example `echo("hi")`: `CALL [1,5,8,["hi"]]` = 8 bytes, `DONE [3,5,"hi"]` = 6 bytes.

Course of a cancellation:

```
Caller                                Callee
CALL  [1,5,9,[…]]        ──────────▶
                         ◀──────────  ITEM [2,5,…]
ERROR [4,5,499]          ──────────▶
                         ◀──────────  ITEM [2,5,…]   (was already in flight, is discarded)
                         ◀──────────  ERROR [4,5,499] (ID 5 is now free)
```

### 6.3 Flow control (credits)

- Every stream direction starts with **16 credits**. Every `ITEM` consumes one credit.
  So the caller has credits only with the input bit and the callee only with the output
  bit; in the opposite direction each side counts how many items it still has to accept.
- Without credit a sender must not send an `ITEM`.
- The receiver grants new credits with `CREDIT [id, n]`. It SHOULD do so as soon as the
  application has processed half of the window (i.e. 8 items), and only while the
  direction is open: after the `DONE` of the input, the callee grants no more. A `CREDIT`
  for a closed or non-existent direction is ignored.
- **Processed** means: handed over to the application (e.g. delivered by the iterator).
  Granting credits for items that only sit in the library's buffer is not allowed;
  otherwise a slow reader would have no backpressure.
- Credits and permitted items saturate at 2^53 − 1. This way no counter can be made to
  overflow by many `CREDIT` frames.
- A receiver that gets more items than permitted MUST cancel the call with `ERROR 400`.

### 6.4 Error codes

| Code | Meaning                                   |
|------|-------------------------------------------|
| 400  | protocol violation in the call / invalid arguments |
| 403  | no permission                             |
| 404  | unknown method                            |
| 421  | not accepted: The callee has already said `$goaway` on this connection (6.6). The handler did not run; the call may be retried on another connection or at another provider, even if it is not idempotent. Also locally for new calls of one's own after a `$goaway` (since 0.111) |
| 429  | too many open calls (section 6.5)         |
| 499  | cancelled by the caller                   |
| 500  | error in the handler                      |
| 503  | target not reachable (relay, section 13.3) |
| 504  | maximum duration of the handler exceeded or too long without credits (4, 9.2) |
| 502  | connection lost – **local only**, is never sent (section 5.1) |

Codes 400–599 are reserved for the protocol. Codes from 1000 upward are free for
applications. Codes 0–399, 502 and 600–999 MUST NOT be sent. A receiver treats them
like 500. `message` is at most 1024 bytes long; a sender truncates longer texts at a
character boundary.

### 6.5 Limits

- A node MUST limit the number of simultaneously open **incoming** calls per connection.
  The recommendation is 64. A `CALL` above this limit is answered with `ERROR 429`, a
  `NOTIFY` above this limit is silently discarded.
- A call counts as open from the `CALL` until the callee has sent `DONE` or `ERROR`. A
  `NOTIFY` MUST count as open as long as its handler is running; otherwise a peer could
  start any number of handlers at once with `NOTIFY`s.
- A **caller** SHOULD NOT have more than 64 calls of its own open per connection; further
  ones SHOULD wait locally. Otherwise a batched burst (5) gets `ERROR 429` for everything
  above the peer's limit.
- Together with the credits (section 6.3), the frame size (section 5) and the byte budget
  per connection (section 9.2), this limits the memory that a peer can occupy at the other
  side. Credits alone are not enough for that: 64 calls × 16 items × just under 64 KB
  would be up to 64 MB. The byte budget of 8 MB is therefore mandatory (MUST), not merely
  a recommendation.
- The byte budget MAY estimate the size of an item (by its encoded size, e.g. length of
  bytes and text plus a few bytes per value). Above the budget, the connection reads no
  further after the current message; so it is exceeded by at most one message
  (65519 bytes). Items of an ended call no longer count: they then belong to the
  application.
- Transport buffers for not yet decrypted messages SHOULD remain small (a few messages),
  so that the budget really limits memory.
- **Note for applications**: As long as the budget is full, `DONE`, `ERROR` and `CREDIT`
  of other calls do not arrive either, on the whole connection. Whoever waits for the
  result of another call on the same connection before collecting items blocks
  themselves. So collect items (or cancel the stream) before waiting on other calls. A
  stream holds at most 16 items (just under 1 MB); only more than 8 full, uncollected
  streams reach the budget.

### 6.6 Closing

Frames go out batched via a queue (5). A hard close (`closeRpc`) discards what is still
in it; a `NOTIFY` shortly before is lost this way, because it has no response that one
could wait for (finding L21). Every implementation MUST therefore also be able to close
gracefully (`closeRpcGracefully` / `CloseRPCGracefully` /
`close_rpc_gracefully`, with a deadline, default 2 s):

1. What is in the queue still goes out.
2. Then the side closes only its sending direction (TCP: FIN). The remote side reads the
   end and closes as on any connection end; only then does this side close too.
   This way nothing that the remote side is still sending is lost, and no reset discards
   data that is in flight.
3. If the end does not arrive by the deadline, it closes hard.

**`$goaway`** (since 0.111; ID 2^20, 7.1): Before the graceful close, a side announces that
it accepts no more calls on this connection. This way no call that is currently in flight
is lost. It is a `NOTIFY` with a reason, at most one per direction:

| Reason | Name | When |
|---|---|---|
| 0 | end | The node or the program ends the connection |
| 1 | idle | idle timeout (5, 9.2) |
| 2 | duplicate | another connection to the same peer is preferred (5.2) |
| 3 | limit | a limit (9.2) is reached |
| 4 | direct | a direct connection replaces the one via a relay (5.2, 13.1) |

- The reason only says how soon it is worth reconnecting (13.1). An unknown, missing or
  wrong reason counts as 0.
- **After its own `$goaway`**, a side answers every new `CALL` with `ERROR 421`, `$ping`
  included, and starts no handler. It checks this before the limit for open calls (6.5) and
  before admission (8.10). It discards new `NOTIFY`s. Running calls in both directions
  finish normally.
- **After the `$goaway` of the remote side**, it keeps serving the remote side's calls until
  it says `$goaway` itself.
- In both cases it starts nothing new on this connection: New calls of its own end locally
  with `421`, including those still waiting for a free slot (6.5). Only its own `$ping` (5)
  continues.
- **Closing**: Once nothing is open any more (calls in both directions and running `NOTIFY`
  handlers) and the `$goaway` of the remote side has arrived, the side immediately closes
  gracefully as above. If it is missing because the remote side does not know `$goaway`, the
  side closes after 2 s without open calls and without traffic. A remote side without
  `$goaway` discards the `NOTIFY` (6.2).
- A responder sends its `$goaway`, like every frame of its own, only after the initiator's
  first transport message (4).
- `closeRpcGracefully` first sends `$goaway` with reason 0. Whoever wants to wait for
  running calls uses `goawayRpc` (TS), `GoawayRPC` (Go) or `goaway_rpc` (Rust) with a reason
  and a maximum waiting time.
- **Stopping a node**: `$goaway` with reason 0 on all connections, at most 2 s for running
  calls, then close gracefully and finally hard.
- A hard close (`closeRpc`) and connection errors (5.1) send no `$goaway`.

The following also applies to closing gracefully:

- A transport without half-close (named pipe of the local transport on Windows,
  11.1) closes entirely after step 1; what has been written still arrives (the node
  flushes its pipe before disconnecting).
- Open calls end locally with `502` as on any connection end (6.2). Whoever needs their
  results waits for them beforehand.
- Graceful close means: the frames are out, not that the handler ran. Whoever needs to
  know that uses a call (kind 0) instead of `NOTIFY`.
- Tools (e.g. the `alligator` command) SHOULD close gracefully at the end.

## 7. Manifest

- The manifest describes the methods that a node offers:
  `[* [name, id, kind]]`, **sorted by `name`** (bytewise UTF-8), deterministically
  encoded (5.4).
- Names and IDs MUST be unique. A name is not empty, is valid UTF-8 and does not start
  with `$` (7.1). Names SHOULD consist only of ASCII letters (`A–Z`, `a–z`),
  digits (`0–9`) and the characters `_ . : / -` and be at most 128 bytes long; only such
  names can be granted individually with tokens (8.3). IDs lie between 8 and 2^53 − 1,
  except 2^20 to 2^21 − 1 (reserved for the protocol, 7.1, since 0.84). The receiver MUST
  reject a manifest that is not strictly sorted by name or violates these rules. Note: in
  JS, `<` and `sort()` compare UTF-16 units; outside the BMP (e.g. emoji) this differs
  from the order by UTF-8 bytes.
- `manifest-hash = BLAKE2s-256(manifest-bytes)[0..16]`. The empty manifest is `80`
  with the hash `fc8447d55641beee0c65d385e8d8539a`.
- A node that offers nothing has the empty manifest and sends its hash in HELLO. There is
  no special value for “no manifest” (such as 16 zero bytes): if the peer then loads
  `$manifest`, the result does not match the hash, and it MUST close the connection.
  Libraries SHOULD set the hash of the empty manifest as the default in HELLO and reject a
  HELLO with a wrong hash length with a clear message instead of just “handshake failed”
  („Handshake fehlgeschlagen“).
- A caller loads the peer's manifest only if it does not yet know the hash, and only
  before its own first call. It MUST check the hash and SHOULD cache manifests
  persistently by hash. If the result of `$manifest` does not match the hash from HELLO,
  it MUST close the connection.
- Descriptions, usage texts etc. do **not** belong in the manifest. Tools (CLI) fetch them
  when needed via a separate method.
- Method IDs are assigned by the callee. It SHOULD keep them stable (append new methods at
  the end) so that caches stay valid for a long time. Frequently used methods SHOULD get
  IDs < 24.

### 7.1 Reserved protocol methods

Names with `$` are protocol methods with fixed IDs. They are not listed in the manifest.
The IDs **0–7 are reserved for protocol methods**. Application methods start at ID 8.
This leaves 16 IDs with 1 byte (8–23) for applications. Since 0.84 (PLANUNG EL22), the
IDs **2^20 to 2^21 − 1** (1 048 576 to 2 097 151) also belong to the protocol: a manifest
with such an ID is invalid (7), the libraries reject it already when a service is
started, and a call of such an ID without a defined method yields `ERROR
404`. 2^20 belongs to `$goaway`; the next protocol method gets 2^20 + 1.

| ID | Name          | kind | Arguments                   | Result                           | Permission   |
|----|---------------|------|-----------------------------|----------------------------------|--------------|
| 0  | `$manifest`   | 0    | `[]`                        | bstr: manifest bytes             | always¹      |
| 1  | `$token`      | 0    | `[token-ref]`               | `[token-bytes, ? seal, ? root-pq-key]` (section 8.11) | always       |
| 2  | `$lookup`     | 0    | `[peer-id]`                 | `[* address-record]`             | like application methods (section 8) |
| 3  | `$revocations`| 2    | `[root-id, since: uint]` | Items: entries with `seq > since`, ascending; result: highest `seq`, `null` for an unknown root (8.8) | always¹ (with rate limit) |
| 4  | `$describe`   | 0    | `[]`                        | map: name → description (7.2)    | always¹      |
| 5  | `$present`    | 0    | `[[* token-ref]]`           | `null` (after verification)      | always       |
| 6  | `$ping`       | 0    | `[]`                        | `null` (4)                       | always       |
| 7  | `$invite`     | 0    | `[code: bstr .size 16, ? back: [root-id, token-result]]` (`back` since 0.85) | `[root-id, token-result]` (2, since 0.84) | always², only over the network and only with `invite` (11.4) |
| 2^20 | `$goaway`   | 4    | `[grund: uint]` (6.6)       | – (no response)                  | always (since 0.111) |

¹ In closed mode (section 8.10) only once the peer is admitted.
² Also before admission, with its own throttles (9.2).

- A call of a reserved ID without a defined (or not yet implemented) method is answered
  with `ERROR 404`. `$manifest` and `$describe` with arguments ≠ `[]` are answered with
  `ERROR 400`.
- `$token` with anything other than exactly one `bstr` of 16 bytes, and `$present` with
  anything other than a list of such `bstr`, are answered with `ERROR 400`. If the node
  does not know the reference in `$token` as a token of its own, it answers with
  `ERROR 404`.
- `$revocations` with anything other than `[bstr, uint]` is answered with `ERROR 400`.
  A node without storage for revocations answers with `ERROR 404`.
- `$lookup` with anything other than exactly one valid peer ID (1) is answered with
  `ERROR 400`. Every peer that may call the node gets its **own** record (in closed mode
  only after admission); records of others only with the right `$lookup` (`right("$lookup")` or a
  matching `right_prefix`, 8.3; otherwise `ERROR 403` and an entry `forbidden` in the audit
  log). The node answers with the stored
  record (2). If it has none and the requested peer is directly connected to it, it asks
  that peer for its own record, adopts it and passes it on (**one hop**, never further).
  Only connections on which it may already send are considered for this (responder only
  after the initiator's first transport message, 4); otherwise the question would wait
  until the deadline. Without a record the result is `[]`. The receiver verifies every
  record (2) and takes only the one for the requested peer ID.
- `$invite` (since 0.84, 2, PLANUNG EL9–EL12) exists only on a node with `invite` and only
  over TCP or a relay; otherwise, and over the local transport, `ERROR 404`.
  Messages (the same in all implementations): `400` `[code, ? back]`, `arguments too
  large` (CBOR of the argument list over 32 bytes, with `back` over 12 288 bytes; checked
  before the types), `code must be 16 bytes`, `back must be [root-id, token-result]`
  (since 0.85; before that `back must be a token-result`), `back rejected: <grund>`; every
  rejection `403` `invite`; the throttles `429` `too many invite attempts`. `back` is the
  counter-token (2, PLANUNG EL15, IC1); without the bit `mutual`, A ignores it.
  `token-result` as for `$token` (8.11).
- `$goaway` (since 0.111, 6.6, PLANUNG VM11) is always processed by a node, even before
  admission and without a rights check. The node ignores a second one on the same
  connection. As a `CALL`, the ID gives `ERROR 404`, like every ID without a method of this
  kind.
- `$describe` returns the descriptions that do not belong in the manifest (section 7),
  e.g. for a CLI or the admin. A node MAY return an empty map.
- **Prefixes of the node** (0.64): names that start with `admin.` or `node.` belong to the
  node itself: `admin.` for administration (11.1), `node.` for functions of the node that
  authorized peers use (`node.load.*`, 13.5; `node.nat.*` and
  `node.relay.*`, 13.2–13.4; `node.conn.hold`, 13.1, since 0.102, ID 82;
  `node.invite.renew`, 2, since 0.86, ID 66;
  `node.devices.revoke`, `node.devices.lost` and `node.invite.gone`, 2, since 0.94,
  IDs 75–77). An application's own methods MUST NOT start this way; the libraries reject
  them when the node is started. All other names, e.g. `load`, `load.datei` or
  `nodes.liste`, are free.
  A **gateway** that forwards methods of other nodes passes on their application methods
  under the same name; `admin.*` and `node.*` of another node only under a prefix of its
  own such as `storage-1/node.load.get`, because under the bare name the gateway itself
  always answers (e.g. with its own load). If application methods of the same name on two
  bundled nodes do different things, it also passes them on with a prefix; if they do the
  same thing, under one name and distributed (13.5).
  **A name is no proof of origin** (0.65): every node can offer a method
  `storage-1/node.load.get` or `image.render`. Who answers is established only by the peer
  ID (Noise, 4); which node a caller trusts is governed by roots and tokens (8, 8.10). In
  load balancing the caller therefore chooses only among providers that it admits: a
  fixed list, or groups under `must` that are attested by a token of one of its own roots
  (13.5, 0.95).
- With `$present` a peer submits further tokens during a running connection
  (section 8.7). The references apply in addition to those from HELLO. The node answers
  only once it has fetched and verified the tokens (result `null`). If one is valid, the
  peer is then already admitted (8.10); calls directly after the response are no longer
  held back.

### 7.2 Descriptions and argument schemas

`$describe` returns per method name:

```
description = {? "desc": tstr, ? "usage": tstr,
                ? "args": schema,     ; always a tuple, because args is an array
                ? "item": schema,     ; items of the output stream (kind 2, 3)
                ? "input": schema,    ; items of the input stream (kind 1, 3)
                ? "result": schema,
                ? "idempotent": bool, ; running it more than once does no harm (13.1, 13.5)
                ? "needs": needs,   ; must, should, important (13.5)
                ? "timeoutS": 0..86400} ; maximum duration in s, 0 = never (4)
```

A **schema** is a small CBOR description, not full CDDL:

```
schema = {"t": typ, ? "opt": bool, ? "min": zahl, ? "max": zahl,
          ? "items": schema, ? "fields": {* tstr => schema}, ? "values": schema,
          ? "elems": [* schema], ? "enum": [* any], ? "desc": tstr,
          ? "media": medientyp / [+ medientyp]}
typ    = "str" / "bytes" / "int" / "uint" / "float" / "bool" / "null" / "any"
       / "array" / "map" / "struct" / "tuple" / "enum" / "peer-id" / "union"
medientyp = tstr   ; RFC 6838 in lowercase, subtype may be "*": "image/png", "image/*"
```

- `min`/`max` bound the length for `str`, `bytes`, `array` and `map`, and the value for
  numbers. A value of type `float` can arrive as an integer (5.4); the check MUST also
  accept integers for `float`. `items` applies to `array`, `fields` to `struct` (map with
  fixed string keys), `values` to `map`, `elems` to `tuple` and `union`. `opt` marks a
  field or element as optional.
- **`union`** (0.62): a value has one of several forms; `elems` lists them (e.g. an image
  as bytes or an address as text). It matches if it matches one of the forms without a
  violation, otherwise the reason is `type` at the position of the union (no path into a
  form). After that the `enum` of the union itself applies; `min`/`max` apply only within
  the forms. A tool lets the user choose the form first.
- **`media`** (0.62, only for `bytes`): formats that a method accepts or delivers, as a
  media type or a list of media types. This is a hint for tools and handlers: the node
  does not check the content (checking the format is the handler's job). A tool SHOULD
  offer only matching files and check a file before sending, by its first bytes, otherwise
  by the system's media type or by the extension.
- **Validation** (normative, `vectors/schema.json`): the result is the **first violation**
  with path and reason. At each position the node checks first the type, then `enum`, then
  `min`/`max`, then the children: arrays and tuples by index, maps and structs by their
  keys in the order of W5 (5.4, bytewise by the CBOR encoding), for structs the keys from
  `fields` and from the value combined. Reasons: `type`, `enum`, `min`, `max`, `missing`
  (required field or element is missing), `unknown` (field or element too many).
  - `str`: `min`/`max` count UTF-8 bytes, not characters.
  - `int`/`uint` accept only integers (`-0` is floating point, W3), `float` both.
    `min`/`max` compare exactly across integer and floating point; NaN satisfies no bound.
  - `struct` is strict: keys are text only, a key outside `fields` is `unknown`. `map`
    accepts keys according to W5 (text or integer); there is no schema for keys. Whoever
    wants to add keys later uses `map`.
  - `tuple`: `opt` only at the end; an element beyond the `elems` is `unknown`.
  - `enum` compares the canonical encoding and MAY also stand alongside another type.
  - If `t` is missing or the type is unknown, no value matches (`type`).
- **Checking schemas themselves** (SHOULD, `vectors/schema.json`, `wellformed` and
  `describes`): a library checks every description already when the service is created and
  does not create it with a broken schema. First error in this order: not a map
  (`schema`); `t` is missing, is not text or is unknown (`t`, path `….t`); then the keys
  according to W5: unknown or not allowed for the type (`key`; `items` only with `array`,
  `values` only with `map`, `fields` only with `struct`, `elems` only with `tuple`),
  wrong value (`value`: `opt` not a bool, `min`/`max` not a number, `desc` not text,
  `enum` not an array, `fields` not a map with text keys, `elems` not an array), children
  recursively, in a tuple a required element after an optional one (`opt`; in a union this
  rule does not apply); finally `t = "enum"` without `enum` and `t = "union"` without
  or with empty `elems` (`missing`). `media` only with `bytes` (otherwise `key`), as a
  valid media type or a non-empty list of them (otherwise `value`). In the description it
  checks `args`, `item`, `input`
  and `result`; `args` MUST be a tuple. Message as in 9.3 with the key as root,
  e.g. `args.elems[1]: opt`.
- The node checks the same schema before the handler (section 9.3). Tools such as the
  admin generate forms from it and check connections in workflows (section 12).

## 8. Permissions: Biscuit tokens

Rights are presented as **Biscuit tokens** (Biscuit v3, Datalog) and checked by the
called node **locally and offline**. There are no replicated group or identity
databases any more.

### 8.1 Roles

- **Root**: issues tokens (e.g. the admin of a network). In the profile `classic`, a
  root is an Ed25519 key; in the profile `pq`, it is a **hybrid root** made of an Ed25519
  and an ML-DSA-65 key (section 8.11). Each node configures a list of
  trusted roots. Its own key is implicitly part of it; in the profile `pq`,
  a node also derives an ML-DSA-65 key from its seed for this purpose
  (`ξ = HKDF(seed, "alligator/2 mldsa", 32 Byte)`, FIPS 204 `KeyGen_internal(ξ)`).
  A root in the list MAY have a **scope** (method prefixes and groups, 8.12);
  without a scope it can grant all rights. A node's own key never has a scope.
- **Holder**: the peer for which a token is issued (its peer ID).
- **Authorizer**: the called node. It checks every `CALL` and `NOTIFY`.
- **Rights exist only through tokens.** There is no list of peers with full access without a
  token ("Friends"). Whoever wants to allow a peer everything, e.g. a device of
  their own, issues a token with `right_prefix("")` and an expiry, using their own key as
  root. In this way expiry, revocation and the PQ seal apply to it as well.
- **Exception: local access.** Calls over the local transport (11.1) are allowed without
  a token. This is a fixed rule of the node, not a configurable list.

### 8.2 Profile

- Biscuit signatures MUST be Ed25519. Biscuit has no PQ signatures; the
  PQ protection is provided by the seal (section 8.11).
- Tokens MUST use only language features from **Datalog v3.0** (block version 3):
  facts, rules, `check if`, strings, integers, bytes (`hex:`), date values,
  `.starts_with()` and `.contains()`. This keeps compatibility with all
  Biscuit libraries as wide as possible. `check all` (from v3.1), `reject if` (from v3.3) and
  third-party blocks (from v3.2) are intended for a later version.
  Byte literals are written in lower case (`hex:ed01…`).
- **Written like this, a token stays in v3.0**: otherwise the parsers of Rust and JS choose
  language features from v3.1 or v3.3.

  | instead of | write |
  |---|---|
  | `$a == $b` (v3.3) | `$a === $b` |
  | `$a != $b`, `$a !== $b` (v3.1, v3.3) | `!($a === $b)` |
  | `["a", "b"]` (array, v3.3) | `{"a", "b"}` (set) |
  | `A \|\| B` (v3.3) | `A or B` between two queries of a check |
- An authorizer MUST reject tokens that contain a block with a version other than 3.
  The libraries for Rust and JS can read newer versions, the one for Go
  cannot. Without this rule, the same token would be decided differently depending on the
  language. What is checked is the `version` field of each block in the Protobuf, by the node
  itself and not via the Datalog parser: Rust and JS, for example, write a block with `!=` as
  version 6.
  **The version alone is not enough**: Rust and JS write `["a", "b"]` as an array
  (term field 9, v3.3) into a block with version 3. Therefore all fields are
  checked in addition (allowlist below).
- **Pre-check** (before the library, the same in all implementations): A token is
  ignored if it is larger than 4 KB, has more than 8 blocks, a block does not have
  version 3, or a Protobuf field does not belong to Datalog v3.0 (limits in 9.2).
  Only then does the Biscuit library see the token and check the signatures.
  The allowlist corresponds to the schema of `biscuit-go` v2.2.3. Varints have
  at most 10 bytes (negative integers need all 10):

  | Message | Allowed fields (number, type) |
  |---|---|
  | Biscuit | 1 `rootKeyId` (Varint), 2 `authority` and 3 `blocks` (SignedBlock), 4 `proof` (Bytes) |
  | SignedBlock | 1 `block` (Block), 2 `nextKey` (PublicKey), 3 `signature` (Bytes) |
  | PublicKey | 1 `algorithm` (Varint, only 0 = Ed25519), 2 `key` (Bytes) |
  | Block | 1 `symbols`, 2 `context` (Bytes), 3 `version` (Varint), 4 facts (Fact), 5 rules (Rule), 6 checks (Check) |
  | Fact | 1 predicate (Predicate) |
  | Rule | 1 head and 2 body (Predicate), 3 expressions (Expression) |
  | Check | 1 queries (Rule) |
  | Predicate | 1 name (Varint), 2 terms (Term) |
  | Term, **exactly one field** | 1 variable, 2 integer, 3 string, 4 date, 6 bool (Varint), 5 bytes (Bytes), 7 set (Set) |
  | Set | 1 elements (Term without field 7); not empty, all with the same field number |
  | Expression | 1 operations (Op) |
  | Op, **exactly one field** | 1 value (Term), 2 unary, 3 binary |
  | unary, binary | 1 kind (Varint): unary 0–2, binary 0–16 |

  A field that is not in the list, a value that is too large for `algorithm` or a
  kind, an empty set or a set with mixed types: error `token-version`.
  A field with the wrong wire type, or a term or an op without exactly one field:
  `token-format`. Reason: Protobuf silently skips unknown fields. `biscuit-go`
  would read such a `check all` (v3.1, field `kind` in the check) as `check if` and
  ignore third-party signatures (field 4 in SignedBlock); it rejects empty or mixed
  sets, biscuit-auth does not.
- Whoever issues or attenuates tokens MUST afterwards apply the same check to the result,
  because not every parser already rejects language features beyond v3.0 when writing.
- Tokens are transmitted in binary (Protobuf), not base64.

### 8.3 Vocabulary

**Facts in the authority block** (issued by the root, only these grant rights):

| Fact                       | Meaning                                                |
|----------------------------|--------------------------------------------------------|
| `holder(hex:…)`            | **Required.** Peer ID (34 or 68 bytes, section 1) to which the token is bound |
| `right("echo")`            | allows exactly this method                             |
| `right_prefix("contacts.")` | allows all methods with this prefix (`""` = all)      |
| `group("admins")`          | membership in a group (rights see 8.4)                 |

Expiry as a check in the authority block:
`check if time($t), $t < 2027-06-30T00:00:00Z;`

Tokens SHOULD be valid for at most 90 days (section 8.8). Nodes MUST have a
synchronized clock. Whoever issues tokens SHOULD leave a margin of at least 5 min at the
start of validity. The authorizer sets `time` to its own clock time without
correction (for safeguarding the clock see section 9.5).

**Facts that the authorizer sets for every call:**

| Fact                  | Content                                                      |
|-----------------------|--------------------------------------------------------------|
| `peer(hex:…)`         | peer ID of the caller, authenticated by Noise                |
| `node(hex:…)`         | own peer ID                                                  |
| `method("…")`         | method name                                                  |
| `kind(n)`             | kind of the method (0–4)                                     |
| `time(…)`             | current time in whole seconds, UTC (`2027-01-01T00:00:00Z`)  |
| `arg(i, v)`           | i-th argument (i < 16), if it can be mapped (below)          |
| `group_right(g, m)`, `group_prefix(g, p)` | local group rights (see 8.4)             |

**Mapping of arguments**: Only the first 16 arguments become `arg` facts, and only
these values (5.4):

| Value | Fact | otherwise no fact |
|---|---|---|
| `int` | integer | −2⁶³ (as a precaution: not every parser reads the literal the same way) and values outside 64 bits |
| `bool` | `true` / `false` | – |
| `bytes` | `hex:…` | – |
| `str` | `"…"` | more than 1024 bytes of UTF-8, or containing `"`, `\`, U+0000–U+001F or U+007F (Datalog strings have no escapes, the parsers differ on this) |
| `float`, `null`, array, map | – | always |

An argument without a fact is not an error; a check that needs it is then not
satisfied. A method name that does not conform to the rules for names below (including
the empty one) yields no facts: the call is then not allowed.

**Names in tokens**: The strings in `right`, `right_prefix`, `group` and in
attenuations (8.6) consist only of ASCII letters, digits and `_ . : / -` and
are at most 128 bytes long (`right_prefix("")` is allowed). The only exception is the name
`$lookup` (7.1, since 0.100): it may appear in `right` and in attenuations, and a call of
`$lookup` yields the facts with `method("$lookup")`. "Letter" here explicitly means
ASCII: the Unicode classes of the languages differ (Rust's
`is_alphabetic` counts different characters than `\p{L}` in JS and Go), and each runtime ships
a different Unicode version. Whoever issues tokens MUST
reject other names instead of escaping them; this way no name can alter the Datalog
text. Tools SHOULD assemble the Datalog text themselves and not use the library's
placeholders (`biscuit-wasm` 0.7.0 aborts with a WASM panic on bytes and
date, A.5).

Tokens SHOULD NOT contain real names, e-mail addresses or other direct identifiers of
persons (14.4). Group and right names describe roles, not persons.

Facts from attenuation blocks grant **no** rights, because authorizer policies
by default trust only the authority block and the authorizer itself.
Attenuation blocks can only restrict (with `check if`).

### 8.4 Groups

The mapping "group → methods" is held **locally by the node**. The token only attests
membership. If the rights of a group change, no token needs to be
reissued.

The group rights are in a file `access.datalog` (11.4). It contains only
facts of these two kinds, and comments:

```
access    = *(empty / comment / fact)
fact      = ("group_right" / "group_prefix") "(" string "," string ")" ";"
string    = DQUOTE name DQUOTE           ; name as in 8.3, without escapes
comment   = "//" to the end of the line  ; whitespace: space, tab, CR, LF
```

- For `group_right`, and as the group, the name is not empty; `group_prefix("g", "")`
  gives the group all methods.
- Rules, checks, policies and other facts are not allowed. A node reads the
  file with its own small parser, not with the parser of the Biscuit library,
  so that all implementations understand it identically, and passes the authorizer a
  canonical text (one fact per line, `group_right("g", "m");`).
- At most 10 000 facts. An error names the line; the node then does not start.
- **One name, one meaning** (0.95): A group name means the same thing throughout the network:
  in the token the membership (8.3), here the rights of the group, in the demand of a
  distributed call the selection (13.5). If a node has `group_right("zone:ch", …)`,
  every token with `group("zone:ch")` gets these rights there. Groups that only
  describe where a node is located or what it counts for (zones) are therefore given
  no rights here; their membership is best placed in a separate, narrow token
  (only `holder`, `group`, expiry), separate from the tokens with rights. An
  organization as a group may have rights at the same time.
- Tokens of a root with a scope attest only the groups within its scope, for the
  rights here (never for `admin.*`) as well as for the proof in 13.5 (8.12, since 0.96).

### 8.5 Authorizer policies (normative)

```
allow if peer($p), holder($p), method($m), right($m);
allow if peer($p), holder($p), method($m), right_prefix($x), $m.starts_with($x);
allow if peer($p), holder($p), method($m), group($g), group_right($g, $m);
allow if peer($p), holder($p), method($m), group($g), group_prefix($g, $x), $m.starts_with($x);
deny if true;
```

- `holder($p)` binds the token to the peer. A Biscuit is otherwise a bearer token:
  whoever copies it could use it. Because Noise authenticates the peer, a
  stolen token is useless without the matching private key.
- All `check if` in the token (expiry, attenuations) MUST be satisfied.
- If a peer has several tokens, each one is checked individually. The call is allowed
  as soon as one leads to `allow`. Without a token no call is allowed, except over the
  local transport (8.1).
- For the protocol methods, the column "Permission" in section 7.1 applies.
- For tokens of a root with a scope, the authorizer first checks the method in code and
  then evaluates them with its own policies (8.12).
- A `CALL` that is not allowed is answered with `ERROR 403`, a `NOTIFY` that is not
  allowed is silently discarded.
- Tokens are bound to the peer, not to a connection: the tokens of all
  connections of a peer apply together (at most 8, 9.2). They are dropped when
  the peer's last connection is closed (they remain in the token cache of 8.7).
- An authorizer MAY cache the decision per (peer, method) for up to 60 s.
  As a result, an expired token can remain effective for up to 60 s longer;
  this is deliberately accepted. A revocation, by contrast, takes effect immediately.
- The following are not cached:
  - Decisions for a peer for which any block of any of its tokens uses the predicate
    `arg`. This is checked statically once when the token is loaded (symbols
    of the blocks, field 1 in the block).
  - Denials in which an evaluation limit (9.2) was reached. Which limit takes effect
    first depends on library and load (`biscuit-go` counts facts only after a
    whole iteration and therefore tends to run into the time limit); otherwise a matter of
    chance would hold for 60 s.
- A new token (HELLO, `$present`) clears the cache for the peer, a new revocation
  clears the whole cache. The cache has a fixed upper bound (10 000 entries).
- Evaluation MUST be bounded (section 9.2: blocks, facts, iterations, time).
  If the evaluation of a token reaches a limit, it grants no rights for this
  call.

**Roots with a scope**: 8.12.

### 8.6 Restriction by the holder (attenuation)

A holder can further restrict its token offline, e.g. for a process that
needs only read access:

```
check if method($m), {"echo", "lb.addrs"}.contains($m)
      or method("contacts.put"), arg(0, $k), {hex:…, hex:…}.contains($k);
check if time($t), $t < 2026-12-21T00:00:00Z;
```

Several `check if` all apply simultaneously. Alternatives are written with `or` within
one check. In the example, `echo` and `lb.addrs` are allowed, as well as
`contacts.put` with one of the two keys, and that only until 2026-12-21.
Sets are written with `{…}`, not with `[…]` (8.2).

The token remains bound to the same holder. **Passing it on to another
key** is not provided for: new tokens are issued by a root. Multi-level
delegation (holder A → peer B) via third-party blocks signed by A is planned for a
later version.

### 8.7 Transmission and caching

- `token-ref = BLAKE2s-256(token-bytes)[0..16]`
- The HELLO contains only `token-ref`s, not the tokens themselves. A peer can
  submit further tokens during the connection with `$present` (section 7.1).
- **Both sides present** (0.95): A node puts the references of its own tokens
  (`held/`, 11.4) into HELLO_I as initiator and into HELLO_R as responder, anew for each
  connection; a token that is added with `admin.tokens.put` it presents on open connections
  with `$present` (11.1), where it belongs to the selection (next item). In this way the initiator
  can also check the responder's tokens, e.g. the groups of a provider in load balancing (13.5).
- **Selection per peer** (since 0.97, PLANUNG EL26): A node names to a peer
  P only those of its own tokens that can be valid at P: first those from an invitation whose
  inviting node or one of that node's own devices is P (`held/<ref>.from`, 11.4,
  without those reported as `lost`), then those without `.from`; one whose `.from` names only
  other nodes, never. At most 8, which is how many `token-ref`s the HELLO holds from metadata
  level 1 on (4). The same selection applies to HELLO_I, to HELLO_R (as soon as HELLO_I names the
  peer ID), to `$token` and to presenting with `$present`; the node's own connection with a relay
  takes the selection for the relay. Otherwise a node with more than 8 tokens could no
  longer choose, and every peer would learn the references of all its tokens.
- Until the tokens from the HELLO are loaded or rejected, the node holds back CALLs
  (except `$token` and `$present`), in both modes and at most until the admission
  deadline (8.10). Otherwise chance decides whether a call that only such a token
  allows gets `403`. NOTIFYs are not held back.
- If the authorizer does not know a reference, it calls `$token(token-ref)` on the peer.
  It MUST check the hash and SHOULD store the token (with seal) permanently under its
  reference. The hash covers only `token-bytes`.
- From the second connection on, rights thus cost only 17 bytes per token.
- An authorizer MUST check size limits before deserializing a token, and check
  signatures only afterwards (pre-check in 8.2, limits in section 9.2).
- When a token is presented, the authorizer checks in this order: pre-check (8.2), already
  present (same `token-ref`), number of the peer's tokens (9.2), signature of a
  trusted root, revocation (8.8), in the profile `pq` the seal (8.11), and finally
  whether `holder` in the authority block contains the peer ID of the presenter. A token of
  another peer does not count (it occupies no slot and does not admit). The node reads the
  holder from the Protobuf without evaluation: `holder` facts with exactly one
  `bytes` term in the authority block.
- From the HELLO and from `$present` the node fetches at most `tokensPerPeer` references
  (9.2), in parallel if it likes; it skips references that are not 16 bytes long. If
  a single token fails (`ERROR 404`, wrong hash, rejected), only that one does not count.
- Only tokens that have passed all checks at presentation are stored. The
  store is not trusted: a token from the store is checked completely again every time it
  is presented (root, revocation, seal, holder). On-disk format
  in 11.4. The token and manifest caches have a fixed upper bound and
  evict the least recently used entries (section 9.2).

### 8.8 Revocation

- Every block has a **revocation ID**: its signature (Ed25519, 64 bytes).
- A root publishes revocations as a grow-only list. Each entry is signed,
  with `external_aad = "alligator/2 revoke"` (not transmitted):
  - Profile `classic`: `COSE_Sign1 { payload: [root-id, seq: uint, revocation-id, until:
    uint] }`, Ed25519.
  - Profile `pq`: `COSE_Sign` with **two** signatures over the same payload, Ed25519
    and ML-DSA-65. Both MUST be valid. An entry is about 3.5 KB in size and is
    transmitted only once per node.
  - Header: The protected header of each signature contains only the algorithm, `{1: -8}`
    (EdDSA) or `{1: -49}` (ML-DSA-65); unprotected headers and the protected header
    of the `COSE_Sign` itself are empty. The Ed25519 signature comes first. ML-DSA-65
    signs the `Sig_structure` from RFC 9052 without a context of its own. Note: −49 comes
    from draft-ietf-cose-dilithium and will be adjusted if IANA assigns a different
    number.
  Nodes fetch new entries incrementally via `$revocations(root-id, since)`.
- **Verification** (MUST, `vectors/revocation.json`): The payload is exactly `[bstr, uint,
  bstr .size 64, uint]`, deterministically encoded (re-encoded byte-identically; a `seq`
  as a floating-point number is invalid), `seq` and `until` at most 2^53−1, and its
  `root-id` is the configured root. The Ed25519 signature is verified according to the rule
  in 1. The unprotected header is an empty map, the
  protected headers are exactly `a1 01 27` or `a1 01 38 30`. In the profile `pq` the
  protected header of the `COSE_Sign` is an empty `bstr`, there are exactly two signatures in
  the order Ed25519, ML-DSA-65, and the ML-DSA key matches the hash in the
  root ID. A node without ML-DSA-65 MUST treat entries in the profile `pq` as
  invalid.
- **Results** when accepting an entry: `ok` (new, stored, the
  revocation ID goes into the authorizer), `known` (`seq` already present), `expired`
  (`until` is past: not stored, but raises the highest known `seq`), `root` (root
  not configured), `invalid`.
- `until` is the latest expiry of the revoked token (Unix time in seconds). After that
  the token is invalid anyway, and every node SHOULD delete the entry (14.3). This way the
  list does not grow forever. The root MUST set `until` at least to the expiry of the
  token, otherwise it would become valid again after deletion. For a token without
  expiry it sets `until = 0`; such entries are never deleted. Tools SHOULD take
  `until` from the expiry in the authority block (attenuations can only
  shorten it) and set `0` if they do not know the token, but only the
  revocation ID.
- `seq` MUST start at 1 per root and increase by exactly 1. A node discards an
  entry whose `seq` it already knows. For each root it remembers the **gapless**
  `seq`: the highest one up to which it knows every `seq`; expired (`expired`) entries and
  those deleted after `until` count as known. If `seq` 7 arrives before 6 (e.g. via
  `admin.revocations.put`), the gapless `seq` stays at 5 until 6 is there.
- If a token contains a revoked ID, it is invalid. A revocation of a later
  attenuation block affects only the restricted copy.
- If the store deletes an entry after `until`, the authorizer also forgets its
  revocation ID (the token has expired anyway). This way the set of
  revoked IDs does not grow forever either.
- `$revocations` is always allowed, without any right in a token, because the entries are
  public and signed. In closed mode the node answers the query
  only after admission (8.10). A node MAY limit the query per peer.
- Response: all stored entries with `seq > since`, ascending, as items;
  the result is the highest known `seq`. If the node does not know the root, it responds
  without items with `null` (not 404, the method exists). From this the requester sees
  that it must ask another peer.
- For each configured root, a node SHOULD query new entries at least every 15 min
  from a peer that also knows this root, and pass them on to peers
  that ask for them. The interval applies **per root, not per
  connection**: if the last query over any connection is more recent, it does not ask
  again. It asks from the gapless `seq` (`since`), so that missing
  entries are fetched later. A result of `null` or an
  error does not count as a query (another connection may ask right away),
  `ERROR 404` does. A query accepts at most 10 000 entries (9.2).
- A node can withhold revocations. Revocation is therefore a supplement,
  not a replacement for short lifetimes: tokens SHOULD be valid for at most 90 days.

### 8.9 Example

A root issues a token for peer A:

```
// authority block, signed by the root
holder(hex:ed017a3f…c901);
group("admins");
right("echo");
check if time($t), $t < 2027-06-30T00:00:00Z;
```

Node N configures locally:

```
group_prefix("admins", "contacts.");
group_right("admins", "lb.addrs");
```

A calls `contacts.put` on N. N then sets `peer(hex:ed017a3f…c901)`,
`method("contacts.put")` and `time(…)`. The 4th policy applies: A has `holder` and
`group("admins")`, and `"contacts.put"` starts with `"contacts."`. The expiry check is
satisfied, so the call is **allowed**.

### 8.10 Closed mode (default)

In closed mode a node answers only peers that it has **admitted**.
This prevents anyone who knows the `appKey` from spying out the manifest and the
descriptions.

- A peer is admitted if it is connected over the local transport (immediately,
  without a token and without a deadline, 11.1), if it is one of the node's own, not lost devices
  or an inviting node or one of its devices from `held/<ref>.from` (since 0.94,
  2, PLANUNG IG9; without rights, so that their messages arrive), or if it presents
  at least one token that
  is signed by a trusted root, contains `holder` with its peer ID in the authority block
  and is not revoked (checked at presentation, 8.7). The authorizer continues to check
  expiry and attenuations on every call. This also applies to roots with a scope, even
  with empty lists (8.12): admission is a question of the signature.
- With the peer's first valid transport message, the node fetches unknown
  tokens with `$token`. The responder's send block (section 4) applies here. If all
  tokens are in the cache, admission is decided immediately and costs nothing.
- Until admission the node answers only `$token`, `$present` and (with `invite`, since
  0.84) `$invite`. It holds back other calls, including `$revocations`. If the peer is not
  admitted after the deadline (`admissionS` in 11.4, default 10 s), the node closes the
  connection (measured at the node from the end of the handshake; at the peer the transit
  time is added). When the deadline expires it checks
  once more, because a token may meanwhile have arrived over another
  connection. The deadline applies only until admission: for an admitted peer it does
  nothing more, after that every call decides.
- **Redeeming** (since 0.84, PLANUNG EL12, IE6): While a `$invite` of the peer is running,
  the deadline is suspended, at most 120 s from the start of the call; after that it continues
  with the remaining time. If several are running, it is suspended until the end of the last
  one. If the redemption succeeds, the new token counts as presented, and the peer is admitted
  before the deadline continues.
- If a token is revoked (8.8), the authorizer removes it immediately, for all
  connections. The connection stays open and the peer stays admitted; every call that
  only this token allowed gets `ERROR 403`. The peer can present a new token with
  `$present`. A new connection with only this token is no longer
  admitted.
- A peer that presents only revoked tokens or tokens of unknown roots is never
  admitted. After the deadline the node closes the connection; its held-back
  calls end at the peer with the local code 502 (connection lost, 6.4), not with `403`.
  This way it does not learn whether the node knows its token.
- **Own connections** (since 0.76): If the node established the connection itself
  (Noise initiator, e.g. to its relay, a reachability helper or a
  service that it calls), it does not close it after the deadline. The non-admitted
  peer gets `ERROR 403` for held-back and later calls until it presents a token with
  `$present`; `$token`, `$present` and `$ping` still work. No rights are gained
  this way. Found in 4b.6: otherwise a node in closed mode severs its reservation at a relay
  that has no token with it after 10 s.
- Held-back calls count against the open incoming calls (6.5, otherwise
  `ERROR 429`) and against the rule that an ID must not be active twice (5.1).
  After admission the node processes them in the order of arrival. It silently discards a
  `NOTIFY` before admission, as well as every `NOTIFY` that the
  authorizer rejects (8.5).
- **The peer is admitted, not the connection**: Tokens apply per peer (8.5).
  As long as a connection with its tokens is open, every further connection
  of the same peer is admitted immediately, even without references in the HELLO. With the last
  connection its tokens are dropped.
- The mode applies in both directions: the initiator can also fetch the
  responder's tokens from HELLO_R and check its calls (e.g. callbacks).
- The **open mode**, in which anyone with the `appKey` may call `$manifest` and `$describe`,
  MUST be switched on explicitly. The authorizer checks application methods
  the same way in both modes.

### 8.11 Hybrid roots and PQ seal (profile `pq`)

If the handshake protected against quantum computers but the root did not, an
attacker would simply compute the Ed25519 root key and issue themselves a token for their
own peer ID. Therefore roots in the profile `pq` are hybrid.

- **Root ID** (68 bytes) = `0x82 0x80 0xC0 0x01` (varint, multicodec `0x300002`,
  private use) ‖ Ed25519 public key ‖
  BLAKE2s-256(ML-DSA-65 public key). The root list of a node contains root IDs.
- **Seal**: The root additionally signs every token with ML-DSA-65 (FIPS 204, pure
  variant, with context):

  ```
  seal = ML-DSA-65.Sign(sk-pq, root-id ‖ revocation-id-0, ctx = "alligator/2 seal")
  ```

  `revocation-id-0` is the Ed25519 signature of the authority block (section 8.8). It
  binds the entire content of the authority block including the next key. Constructing a
  different block with the same signature would mean breaking SHA-512 (reduced to 252 bits).
  Not even a quantum computer can do that. Because the signature is a fixed field,
  the seal does not depend on how a library serializes the token.
- `$token` returns `[token-bytes, seal, root-pq-key]`. `root-pq-key` is the root's public
  ML-DSA-65 key (1952 bytes); the recipient checks it against the hash in
  the root ID and stores it.
- An authorizer in the profile `pq` MUST require a valid seal for every token.
  If it is missing or invalid, the token grants no rights.
- A root from the profile `classic` cannot issue a seal. A node in the profile
  `pq` MUST therefore reject it already at setup (configuration 11.4,
  `admin.roots.add`) instead of silently keeping it. A hybrid root is also valid in the profile
  `classic`; there only its Ed25519 part counts.
- Costs: seal 3309 bytes, once per token and node, then in the cache. In the handshake and
  on calls: 0 bytes.
- Attenuation blocks need no seal because they can only restrict. An
  attenuation does not change block 0; the seal therefore remains valid and is passed on with the
  restricted copy.
- **Residual risk**: Attenuation blocks are chained with Ed25519. Someone who possesses a
  restricted copy *and* has a quantum computer could remove the restrictions.
  For this they would also need the holder's key, however, because the token is bound to the
  holder's peer ID. Restricted copies should therefore go only to processes that
  the holder trusts anyway.
- Address records stay with Ed25519: a forged record can only direct to a wrong
  address, where the PQ authentication fails (section 4.1). That is DoS,
  not a break-in.

### 8.12 Scope per root (since 0.96)

A node MAY give a root that it trusts a **scope**: which methods
its tokens allow directly and which groups they attest. This way a
data center can grant only `compute.*` and attest its servers as `zone:ch`, a
partner only members of `org:partner`. The scope is purely local: tokens, protocol
and protocol version stay as they are, and different nodes may restrict the same root
differently. Since 0.96 this also unifies the roots with a scope from 0.82 (the
invitation root and the roots of own devices, 2) (PLANUNG ZB1).

- **Form** (11.4): An entry in `roots` is a root ID in text form (without a scope)
  or `{"id": root-id, "scope": {"prefixes": [* name], "groups": [* name]}}`. An object
  without `scope` (or with `null`) means without a scope. In the validated configuration
  (`admin.config.get`, writing back), a root without a scope is always a text string, one
  with a scope always an object with both lists.
- **Allowlist**: `prefixes` are method prefixes as with `right_prefix` (`""` = all
  methods); they limit only the **direct** rights from `right` and `right_prefix`.
  `groups` are whole group names: only these memberships may be attested by the root's
  tokens, and the rights that `access.datalog` gives these groups (8.4) apply to
  every method except `admin.*`. If a list is missing or empty, nothing is allowed in that
  respect: `{"prefixes": [], "groups": ["chat"]}` gives rights only via the group
  `chat` (this is how the invitation root, which is also used to issue counter-tokens, and
  the roots of own devices are listed, each with the groups from `invite.groups`),
  `{"groups": ["org:partner"]}` without an entry for
  `org:partner` in `access.datalog` only attests the membership. At most 32
  entries per list; prefixes are names per 8.3, `""` allowed (`node check` then warns),
  groups not empty.
- **Rules in code**: Before the authorizer evaluates a token of a root with a scope,
  it decides in code which rules apply to the method: the direct ones if it starts with
  a prefix of the scope, for `admin.*` only with a prefix that itself starts with
  `admin.` (`""` does not count there); those via groups if it does not start with `admin.`
  and the scope has groups. If none applies, the token is skipped for this call.
  This applies to all methods, including `$lookup`, `node.*` and `node.load.*`.
  No fact in the token can influence this decision.
- **Groups in the policy**: Instead of the policies from 8.5, such tokens are subject to a
  variant in which each group of the scope appears as a constant, per group:

  ```
  allow if peer($p), holder($p), method($m), group("org:partner"), group_right("org:partner", $m);
  allow if peer($p), holder($p), method($m), group("org:partner"), group_prefix("org:partner", $x), $m.starts_with($x);
  ```

  plus, if the direct rules apply, the two rules for `right` and `right_prefix`
  from 8.5, and `deny if true;`. If the group rules do not apply, they are absent. Not via
  facts such as `allowed_group(…)` or `scope_group(…)`: facts in the authority block act like
  those of the authorizer, a restricted root could write them into the token itself; a
  constant in the policy cannot be changed by any token. The authorizer generates the three
  variants (direct, groups, both) once per root and keeps them until the scope
  or `access.datalog` changes.
- **Takeover protection**: Tokens of a root with a scope **never** allow `admin.roots.*`
  and `admin.config.set` (11.1), not even with `adminRemote` and a matching prefix; otherwise
  it could remove its own limits via `admin.roots.scope`. Via groups they never
  allow `admin.*`, even if `access.datalog` maps a group there; other `admin.*`
  only directly with a prefix that starts with `admin.`.
- **Admission, revocation**: unchanged (8.8, 8.10, 8.11); a token of a root with a
  scope admits the peer even if it allows no method. A node's own key
  is not listed in `roots` and never has a scope.
- **Effective immediately**: If a scope changes (admin API or restart), the
  authorizer clears the decision cache (8.5) and the cache of the groups (13.5);
  loaded tokens stay loaded.
- **Proof of groups** (13.5): From each token only the groups within the scope of
  its root count, after that `trustGroupsFrom` acts as before. Partner and
  organization roots are best entered with a scope instead of with
  `trustGroupsFrom`.
- **Privacy**: The scope stays with the node. It goes into no HELLO, no record
  and no response to peers, only into the admin API; it names prefixes and group names,
  no persons.
- **Older nodes** read an object with `scope` in `roots` as an error (`type` before 0.82,
  `unknown` from 0.82 to 0.95) and do not start; so they never run without the limit.
  Whoever downgrades removes the scopes first.

Example (node of a clinic):

```json
"roots": [
  "ed01…eigener",
  {"id": "ed01…rz", "scope": {"prefixes": ["compute."], "groups": ["zone:ch"]}},
  {"id": "ed01…partner", "scope": {"prefixes": [], "groups": ["org:partner"]}}
]
```

A token of the data center with `right_prefix("")` directly allows only `compute.*`; a
token of the partner with `group("admins")` achieves nothing, with `group("zone:ch")` it
attests no zone, with `group("org:partner")` it gets the rights that `access.datalog`
gives `org:partner`, except `admin.*`; neither of the two reaches `admin.roots.*` or
`admin.config.set`.

## 9. Security

### 9.1 Threat model

The specification is meant to protect against the following attackers:

| Attacker | Capabilities | Protection |
|---|---|---|
| Passive eavesdropper | reads all traffic, also for later decryption | Noise, forward secrecy, profile `pq` |
| Attacker with a quantum computer | breaks X25519 and Ed25519, actively or retroactively | profile `pq`: hybrid confidentiality and authentication (4.1), hybrid roots (8.11) |
| Observer of metadata | sees sizes, timing, discovery entries | metadata levels (5.3), blinded IDs (2), uniform failure (4) |
| Peer with admin rights over the network | wants to take over a node | root list and settings local only by default (11.1); no full access without a token (8.1) |
| Abuse of `node.nat.dialback` | wants other people's machines to be dialed | only the caller's IP, 4 tests per minute, the same address once (13.2) |
| User of a relay | wants to consume bandwidth or read along | right required, limits; encrypted end to end inside (13.3) |
| Caller of a workflow | wants to reach more through the flow than they are allowed to themselves | flow token only with the flow's rights, restricted to target nodes; no `admin.`, `$` or `flow.` calls from flows (12.2, 12.3) |
| Active attacker on the network | modifies, replays or drops packets | authenticated keys, AEAD, responder's send lock (4) |
| Stranger without `appKey` | reaches the ports | message 1 fails; limits (9.2) |
| Participant without rights | completes handshakes, generates any number of peer IDs | closed mode (8.10), limits (9.2) |
| Authorized peer | wants more than its token allows, or to exhaust resources | policies (8.5), credits (6.3), limits (6.5, 9.2), argument checking (9.3) |
| Thief of a token | has the token bytes, but not the key | `holder` binding to the peer ID verified by Noise |
| Thief of a node or root key | impersonates a node or issues tokens | revocation, short lifetimes, emergency procedure (9.4) |
| Malicious participant in discovery | delivers false, old or oversized records | signature, `seq`, limits, dialing rules (2) |
| Supply chain attack | manipulated dependency | requirements for implementations (9.3) |

**Non-goals** (residual risks):
- **Who talks to whom**: The metadata levels (5.3) hide content, size and, at level 2,
  also activity, but not the IP addresses of the communicating parties. A relay (13.3)
  hides the IP addresses from each other, but itself sees who is connected to whom. Only
  an anonymization network hides this completely.
- **Attenuated token copies against quantum computers**: see the residual risk in 8.11.
- **Constant time in JS**: JavaScript does not guarantee constant running time.
- **Compromised node with a valid token**: It remains effective until revocation or expiry.
- **Volumetric DoS**: Only protection at the network level helps against pure bandwidth attacks.
- **Bugs in the application**: Authorization decides *who* may call a method, not what
  the handler does with the arguments.

### 9.2 Limits

Every node MUST limit the following resources. The values are recommendations (SHOULD)
and can be configured (names and permitted ranges in 11.4).

| Limit | Recommendation | When exceeded |
|---|---|---|
| Connections in total (own ones included, since 0.101) | 1024 | close the new connection immediately; the node then dials none of its own (error `limit`) |
| Connections per peer ID (own ones included, since 0.101) | 4 | close the new connection; the node then dials none of its own (error `limit`) |
| Connections per IPv4 address or IPv6 /64 (IPv4 in IPv6, `::ffff:a.b.c.d`, counts as IPv4; connections over the local transport do not count, 11.1; behind a proxy from `ws.trustedProxies` the forwarded IP counts, 3.1) | 16 | close the new connection |
| handshakes running concurrently | 64 | close the new connection |
| new handshakes per IP (without the local transport, 11.1) | 10 per second | close the new connection |
| Duration of a handshake (over WebSocket from TCP accept, including the upgrade, 3.1) | 10 s | close the connection |
| Time until admission (8.10) | 10 s | close the connection |
| Idle timeout | 5 min without open calls, incoming `NOTIFY`s with a running handler included (6.5); an open `node.conn.hold` (13.1) counts as an open call (not at metadata level 2 for configured peers) | `$goaway` with reason 1 (6.6), then close |
| open incoming calls per connection | 64 | `ERROR 429` (6.5) |
| buffered bytes per connection (MUST, 6.5) | 8 MB (items the application has not yet picked up; the size may be estimated) | stop reading from the socket until the application has processed data (backpressure via the transport; no deadlock, because picking up empties the buffer; note for applications in 6.5) |
| Tokens per peer | 8 | ignore further ones |
| Size of a token | 4 KB | ignore the token |
| Blocks per token | 8 | ignore the token |
| Datalog evaluation | 1000 facts from the tokens, 100 iterations, 5 ms (always set explicitly, the default values of the libraries differ) | the token grants no rights for this call; do not cache (8.5). The time is wall-clock time and is not always sufficient under load: if the evaluation ends because of the time, the node SHOULD repeat it once before rejecting |
| Token cache | 10 000 entries | evict the least recently used |
| Entries per query of `$revocations` (8.8) | 10 000 | abort the query, continue at the next interval |
| Manifest cache | 1 000 entries | evict the least recently used |
| Address record | 16 addresses, 1 KB (without `static-ek`) | discard the record |
| Cache of static ML-KEM keys | 10 000 entries | evict the least recently used |
| Fetching static keys (4.1) per IP (not over the local transport) | 10 per minute | close the connection without a response; entry `rejected` with `keyFetch` (9.3) |
| Reconnection for static keys (4.1) | 2 per connection request | connection error |
| concurrent connection attempts of the connection manager (13.1; also with `"connect": false`; an attempt via a relay is one, dialing the relay for it takes no further slot) | 8 | wait, in the order they were started |
| `node.nat.dialback` per caller | 4 per minute, the same address once | `ERROR 429` |
| `node.nat.dialback` concurrently in the node | 4 | `ERROR 429` |
| `node.load.watch` per connection | 1 | `ERROR 429` |
| `$invite`: failed attempts (`403`) per IPv4 address, IPv6 /64 or relay peer (since 0.84) | 5 in 10 min (fixed window from the first failed attempt; `400` and `429` do not count) | `ERROR 429` until the end of the window |
| `$invite` in the node (since 0.84) | 4 at once, 60 attempts per minute | `ERROR 429` |
| Arguments of `$invite` (since 0.84) | 32 bytes, with `back` 12 288 bytes (CBOR of the list) | `ERROR 400` |
| Relay: reservations | 128 | `ERROR 429` |
| Audit log: entries | 100 per second (fixed window from the first entry) | discard and count; entry `dropped` (9.3) |
| Backlog of a live stream of the admin API (11.1) | 1024 items | end the stream with `ERROR 429` |
| Relay: forwarded connections | 256 | `ERROR 429` |
| Relay: data rate per connection | 1 MB/s | stop reading (backpressure) |
| Relay: duration of a reservation | 1 h, then renew | end the call with `DONE` |
| Workflow run | 100 steps, 60 s, 16 parallel subcalls, 8 MB, 10 000 CEL cost units | `ERROR 500` (12.4) |
| Workflows per flow host | 1000 | reject `admin.flows.put` with `ERROR 429` |
| concurrent workflow runs per host | 256 | `ERROR 429` |
| Connection attempts of the connection manager per target IP (IPv6 per /64, a DNS name by itself; hints of the application included; via a relay the IP of the relay counts if the manager first has to dial it for this) | 10 per minute | skip the attempt |
| open `node.conn.hold` (13.1) | 1 per connection, 256 in the node | `ERROR 429` |

On Datalog evaluation: For the facts limit, the libraries count all facts of the
evaluation, including the local ones (8.4, up to 10 000) and those of the call, but check
them only when new facts are created. A node therefore passes the library
`datalogFacts + Zahl der lokalen Facts + 21` (5 facts of the call, at most 16 `arg`);
otherwise, with a large `access.datalog`, every token with a rule fails. A step limit, such
as biscuit-auth (Rust, JS) additionally has (default 1000), MUST be off (`max_steps` set
to the largest value): `biscuit-go` does not know it, and as few as 300 facts in a token
or 2000 local facts exceed it, because every fact considered counts. The time limit
protects against expensive tokens, not against a fully loaded machine. A node SHOULD
parse policies and local facts (8.4) only once and evaluate the authorizer once at startup
with a probe token that takes the same path as real calls (policies, local facts, facts
of the call, expiry, prefix). Otherwise the first check can break the time limit: in JS,
without warm-up, it takes about 20 ms because of the compilation of the WASM, with too
simple a probe token still 13 ms, with the real path under 1 ms and afterwards around
0.1–0.2 ms.

Why the byte budget is necessary: Credits limit only the number of items. Without a
budget, a peer could in the worst case occupy 64 calls × 16 items × 64 KB = 64 MB per
connection.

### 9.3 Requirements for implementations

- **Check arguments**: Libraries SHOULD offer a schema for the arguments per method
  (types, lengths; format in section 7.2) and check it before the handler. On a violation
  the node answers with `ERROR 400`. Without a schema, only the size of a frame (5) limits
  the arguments.
  - **Order**: unknown method `404`, wrong kind `400` (6.2), not permitted `403` (8.5),
    only then the schema `400`. This way a peer without the right cannot probe the
    schemas through the errors. A `NOTIFY` with wrong arguments is silently discarded.
  - **Message** (SHOULD): `<pfad>: <grund>` with the path starting at `args`, index and
    integer keys in brackets, text keys with a dot, e.g.
    `args[0].limits.connections: type`. This way all implementations report the same text.
  - What is checked is `args`. The node SHOULD check `input` (items of the input stream)
    in the same way, each item before the handler: At the first violation it ends the
    call with `ERROR 400` and the message starting at `input` (e.g. `input.n: type`) and
    cancels the handler; the wrong item does not reach it. `item` and `result` describe
    the node's own output.
  - **Check outputs** (`vectors/output.json`): The called node SHOULD check the result
    and items against `result` or `item` before sending. A wrong item does not reach the
    wire; the handler gets the error when sending, every further send fails likewise, and
    the call ends with `ERROR 500` without text (like a crash, no schema details to
    strangers), even if the handler catches the error. Locally the hook `onHandlerError`
    reports the location, e.g. `result.total: type` or `item: min` (path as for `args`,
    root `result` or `item`). If the result is missing, `null` is checked. Can be switched
    off in the library if the check is too expensive.
    The caller MAY check itself with the option `validate`: The library fetches
    `$describe` once per connection and checks the result and each item when the
    application picks it up; at the first wrong item it cancels the call (`ERROR 499`)
    and reports `item: …` locally, also when the result is picked up later; it reports a
    wrong result as `result: …`. This way it does not have to trust a foreign node
    blindly.
  A method MAY set a smaller limit for the item size.
- **Audit log**: A node SHOULD log: rejected calls (403) with peer ID and method,
  connection errors (5.1), invalid tokens, refused connections (9.2, 8.10). The log itself
  has a rate limit (9.2). Peer IDs appear in it pseudonymously; retention periods and
  truncation of IP addresses are in section 14.3.
  - **Entry** (SHOULD, `vectors/audit.json`): CBOR `audit-entry` (Appendix C), that is,
    `[zeit-ms, art, peer, ip, detail]`. `peer` is the pseudonym (16 bytes, 14.3) or
    `null`, `ip` the address in the notation from 14.3 or `null` (always `null` for
    connections over the local transport, 11.1).
  - **Kinds**:

    | Kind | When | `detail` | `peer` | `ip` |
    |---|---|---|---|---|
    | `forbidden` | `ERROR 403` on an app method; forbidden NOTIFY after admission | method name | yes | no |
    | `token` | `addToken` with a result other than `ok`/`duplicate` (8.7); token from `$token` does not match the reference | result or `hash` | yes | no |
    | `conn` | length 0 or decryption failed | `transport` | yes | yes |
    | `conn` | CBOR or frames invalid, rule from 5.1 violated | `protocol` | yes | yes |
    | `rejected` | limit before the handshake (9.2) | `total`, `handshakes`, `ip`, `rate` | no | yes |
    | `rejected` | limit per peer after the HELLO (9.2) | `peer` | yes | yes |
    | `rejected` | fetching static keys per IP (9.2, since 0.101) | `keyFetch` | yes | yes |
    | `rejected` | admission deadline expired (8.10) | `admission` | yes | yes |
    | `invite` | redeeming an invitation with `$invite` (2, since 0.83; written since 0.84) | reason `ok`, `unknown`, `expired`, `used`, `declined`, `rate`, for a known invitation ` <id>`; never the code | yes | no |
    | `dropped` | first entry after discarded ones (rate limit) | number as text | no | no |

  - **Sparing** (14): The IP address appears only for events of the connection (`conn`,
    `rejected`). Arguments never go into the log. A normal end of a connection, socket
    errors and failed handshakes (without a peer ID, mostly scanners; bounded by 9.2) do
    not go into the log. A NOTIFY before admission is discarded without an entry.
  - Errors while writing the log do not stop the node.
  - **Reading** (`admin.log`, 11.1): with a folder, from the daily files starting at the
    day of `since`, otherwise from memory. A file with a broken end (abort during
    writing) is read up to the first entry that cannot be read.
- **Supply chain**: as few dependencies as possible, lockfiles with fixed versions,
  regular checks for known vulnerabilities (e.g. `npm audit`, `govulncheck`,
  `cargo audit`). Own
  cryptography implementations (e.g. Noise in JS) MUST be checked against the test
  vectors (Appendix B) and against a second implementation.
- **Error texts**: With `ERROR 500`, no internal error text SHOULD be sent (stack traces,
  paths, messages from libraries). Text belongs only to codes that the handler sets
  deliberately.
- **Secrets**: Seeds, `dk` and derived keys are overwritten after use, as far as the
  language permits.
- **Logs are metadata**: A log with peer IDs and methods shows who did what when. Logs
  MUST be deleted after at most 30 days (14.3); contents of arguments do not belong in
  the log.

### 9.4 Emergency: stolen keys

- **Node key**: revoke all tokens of this holder, generate a new key, issue new tokens.
- **Root key**: remove the root from all root lists (configuration of every node), create
  a new root, reissue all tokens.
- Networks SHOULD use separate roots per area of responsibility, so that a loss does not
  affect everything.
- **Personal data**: check whether personal data is affected and, if so, comply with the
  notification obligations (GDPR 72 h, Swiss FADP as soon as possible; section 14.5).

### 9.5 Time of day

Expiry of tokens and validity of address records depend on the clock. Whoever can tamper
with a node's clock (e.g. via spoofed NTP) can extend expired tokens. Nodes SHOULD
therefore use authenticated time (NTS instead of NTP). If the node's own clock deviates
by more than 5 min from the `seq` times of fresh address records of other peers, the node
SHOULD report this in the log.

### 9.6 Quantum computers

A quantum computer that breaks cryptography would break X25519 and Ed25519. ChaCha20 and
BLAKE2s with 256 bits remain secure. In the profile `pq`, every point at which such a
computer could do damage is protected in a hybrid way:

| What | Threat | Protection in profile `pq` |
|---|---|---|
| Confidentiality | traffic recorded today is decrypted later | ephemeral ML-KEM-768 (4.1) |
| Authentication of peers | active attacker impersonates a peer | static ML-KEM-768 keys (1, 4.1) |
| Root keys, tokens | arbitrary tokens forgeable | ML-DSA-65 seal (8.11) |
| Revocations | revocations forgeable (invalidating other people's tokens) | second signature with ML-DSA-65 (8.8) |
| Address records and pkarr entries | steering to false addresses | stays Ed25519: only DoS, because PQ authentication fails (8.11) |
| Attenuation blocks | removing restrictions (usable only with the holder key) | residual risk (8.11) |

Everything stays hybrid: An attacker has to break both the classical and the post-quantum
scheme. So even a later weakness in ML-KEM or ML-DSA alone does no harm.

Exchangeability: via the multicodec prefix of peer ID and root ID, the `features` bits
and the algorithm header in COSE.

According to the draft NIST IR 8547, schemes such as Ed25519 and X25519 are to be
considered deprecated from 2030 and no longer permitted from 2035. The profile `classic`
is therefore only a transitional option.

## 10. Comparison with Alligator 1.x

| What                      | Alligator 1.x                                 | Alligator v2                                   |
|---------------------------|-----------------------------------------------|-------------------------------------------|
| Addresses                 | URL `shs+tcp://key@host:port`, one per entry  | peer ID + multiaddr list, signed records  |
| Handshake                 | SHS (~320 B, 2 RTT) + entire manifest         | Noise IK, 1 RTT; 4.7 KB (`pq`) or 222 B (`classic`) |
| Manifest                  | on every connection, with `desc`/`usage`      | 16-byte hash, fetched only on cache miss  |
| Method addressing         | string path per call                          | integer ID (1 byte)                       |
| Call model                | async/source/sink/duplex, no stream result    | one primitive + notify, result also with streams |
| Overhead per message      | box stream 34 B per chunk                     | 18 B per bundled packet                   |
| Flow control              | none                                          | credits per call                          |
| Rights                    | replicated groups/identities (full sync)      | Biscuit, checked locally, cached by hash  |
| Idle                      | app ping every 15 s per connection            | 0 bytes                                   |
| Post-quantum              | no                                            | profile `pq` by default: confidentiality, authentication and roots hybrid |
| Metadata                  | sizes and peer IDs visible                    | padding by default, cover traffic selectable, blinded IDs |
| Administration            | admin app, identities and groups by replication | uniform admin API, tokens can be signed offline |
| Reachability              | not part of Alligator 1.x                     | automatic setup, relay, hole punching, load balancing |
| Workflows                 | no                                            | connect functions as a graph, offer as a new method |
| Overload protection       | none                                          | limits for connections, calls, bytes, tokens |

## 11. Administration

A network is administered with the `alligator` command (a program in Rust, since 0.53;
command line and later the desktop app, see `PLANUNG.md`; output in German or English
according to the system language, `--lang de|en`). The same command also starts nodes:
`alligator run [node.json] [--engine rust|node|go] [--program datei]
[--module datei.ts]…` with admin API. `rust` (default) runs the node in the process,
`node` in Node.js with the functions and streams of the modules (each exports `methods`;
`--module` selects `node` by itself), `go` with the program `alligator-node` or a program
of your own that uses the library. Each engine reports itself with one JSON line on stdout
(`peer`, `addresses`, `webSockets`, `local`, `discovery`, `methods`; `webSockets` since
0.90: the URLs of the WebSocket listeners according to 3.1; since 0.110 `"newKey": true`
if the node has just created its seed, 11.4).
`alligator run` passes on all other lines of the engine unchanged, before and after the
start line (since 0.106; previously the standard output after the start line was lost).
Without a start line after 15 s, the command says what it is waiting for and keeps
waiting. The startup text names the origin of the custom methods (modules or the program).
Ctrl+C ends the engine cleanly (it receives Ctrl+C itself) and the command reports
"node stopped"; a second Ctrl+C ends it immediately.
`alligator ui` starts the desktop app (`alligator-ui` next to the command, Tauri, since
0.55); since 0.57 it can also sign (root file, tokens, revocations, tickets with QR code),
and since 0.58 it can start nodes like `alligator run` (the same engines and the same
start line), create new ones like `alligator node init` and edit `node.json`. Nodes
started by the app keep running when the window is closed (icon in the notification
area) and end with the app. Since 0.59 it is available as an installer with signed
updates (11.5). A ticket from `node.json` without specified addresses takes the listen
addresses except `0.0.0.0`, `::` and port 0 (which only the system chooses when
listening).
`root`, `token`, `ticket` and `release` (signing updates, 11.5) run offline with the
root key, `node …` talks to running nodes. This section specifies what every node
implementation MUST offer for this, so that an admin can administer nodes in JS, Go and
Rust in the same way.

`alligator new project|network|service <name>` (since 0.110) creates projects: code per
service under `services/<name>` (Rust, TypeScript or Go), the settings per network
separate from it under `networks/<netz>/<service>` (`node.json` and `access.datalog`
according to 11.4, without a seed), and per network one `net.json` with `appKey`, profile,
roots and the address to listen on. The root of each network lies outside the project, in
`.alligator` in the user folder (`ALLIGATOR_HOME`). Only the command reads `project.json`
and `net.json`; at runtime a node needs only its folder with `node.json`.
`alligator dev [name]… [--network dev]` (since 0.110) builds and starts the services of a
project with the tool of their language (recognized by `Cargo.toml`, `package.json` or
`go.mod`) and the settings from this network, shows their output with the name in front,
and rebuilds and restarts a service when its code or its settings change. If it does not
build, the previous version keeps running.

The command line reaches a running node via the admin API (`alligator node …`,
informative):
- **Local target**: `node.json` suffices; peer ID, app key, profile and the address of
  the local transport (11.1) follow from it. No token is needed.
- **Target over the network**: peer ID, address, app key, profile and a token that the
  root has issued to the admin. The admin is a peer with its own identity (`admin.seed`,
  never check it in, like `node.seed`); it SHOULD use the same identity locally as well,
  so that the audit log recognizes it again.
- The remembered target (`admin.target.json`) contains only paths and public
  information, no keys.
- **No target specified** (since 0.104): first the options, then the remembered target,
  then the `node.json` in the working folder; `--node` also takes a folder (its
  `node.json`). Where peer ID and address are required, a ticket (2) suffices:
  `--peer alg1…` (text or file, `--addr` then only in addition) and
  `node connect <node.json|ordner|ticket|peer-id>`; the profile follows from the peer ID.
  `token issue` also takes a ticket instead of the peer ID.
- **Clear messages** (since 0.104): If nobody is listening at the address (no pipe, no
  socket, TCP refused), the tool reports "no node running" or "nothing answers" instead of
  a failed handshake (Rust: `TransportError::Unreachable`). The codes 403, 404, 429, 499,
  502, 503 and 504 appear with an explanation. The command rejects an address that Git Bash
  has turned into a path (`C:/Program Files/Git/ip4/…`), pointing to
  `MSYS_NO_PATHCONV=1`. `alligator --version` states the version.
- **Readable output** (since 0.104): times as a date (`since`, `end` in `node peers`), empty
  `addresses` as a note that the node knows no public address, bytes that `$describe`
  describes as a multiaddr (e.g. `node.nat.observed`) as text. `node methods --own` shows
  only the methods without `admin.` and `node.`. `node call` calls the protocol methods
  `$manifest`, `$lookup`, `$describe` and `$ping` via their fixed ID (7.3). The table of
  `--candidates` has aligned columns and shortened peer IDs (6 characters … 6 characters,
  like the app). Descriptions of built-in methods (`desc` in `$describe`) contain no numbers
  from PLANUNG.
- **Calling as a node** (since 0.107): `--as <node.json|ordner>` uses, over the network
  (`--peer`), the identity of this node and its tokens from `held/`, those for the target
  first (like the node itself, EL26), instead of `admin.seed` and `--token`; the `appKey`
  comes from its `node.json`. This is how to call e.g. as an invited node. Locally `--as`
  does not apply. `node config set invite.groups='["g"]'` switches invitations on.
- **Cancelling** (since 0.106): Ctrl+C during `node call` (also with `--balance`) cancels
  the call with CANCEL (ERROR 499, 6.1), closes the connection in an orderly way and reports
  this; a second Ctrl+C ends the command immediately.
- A silently failed handshake (9.3) looks the same to the tool whether the peer ID or the
  app key is wrong or a limit took effect. A tool SHOULD therefore retry it a few times
  with increasing pauses (e.g. 250, 500, 1000 ms) and then name all possible causes.
- If the node closes the connection only after the handshake (not admitted, 8.10: no
  valid token by the deadline), the tool sees `502` on the first call. It SHOULD report
  this as "not admitted" („nicht zugelassen“), with the causes: no token for its own peer
  ID, token expired or revoked, root unknown to the node, limit of the node.
- The tool's own identity has a separate peer ID per profile (same seed). A tool SHOULD
  show both; a token for the tool names the ID in the profile of its root.
- **`node call` by kind** (0.68): The kind is in the manifest (7.1). A call shows the
  result, notify nothing. A source shows its items one per line (JSON, bytes as `hex:…`);
  with `--out datei`, bytes items go into the file, any other item is an error. Sink and
  duplex send `--in datei` in chunks of 32 KiB as bytes, otherwise one item per line of
  standard input (JSON, `hex:…` or text; empty lines do not count, end with Ctrl+Z or
  Ctrl+D); a duplex shows the responses while it is sending. After a stream, the result
  follows as the last line, unless it is `null` (always for a sink). `--in` applies only
  to sink and duplex, `--out` only to source and duplex. With `--balance` (13.5) the same
  applies; a balanced sink takes its input up front as a list, because it can start anew
  elsewhere. At the end the command closes its connections gracefully (6.6), so that a
  notify also reliably goes out (since 0.69; before that, it waited for a response from
  `$describe` for this).
- If a method has an argument schema (`args` as a tuple, 7.2), a graphical tool SHOULD
  offer a form derived from it (one field per element according to type, `opt` at the end
  left empty = omitted) and JSON only on request. Lists and maps as entries to add and
  remove, optional fields of a `struct` to switch on, for `union` the form first; likewise
  for the items of the input stream (`input`).
- A tool shows secrets masked until they are revealed: tokens, tickets, passphrases, the
  app key (also in `node.json` in the editor). Copying yields the whole value. IDs (peers,
  roots, revocations) are not secrets; a tool SHOULD nevertheless be able to mask them
  everywhere on request (shoulder surfing).
- Files: A value is limited to just under 64 KB (5). A tool therefore sends a file to
  methods of kind 1 or 3 as a sequence of bytes items (chunks up to 60 KB) and, on
  request, writes bytes items from kind 2 or 3 concatenated into a file. It MAY read
  individual bytes values (argument, result) up to 60 KB from a file or save them to one.
  Files are read and written by the part with file access, not by the UI.
- Arguments on the command line are JSON, bytes `hex:…`; the response shows bytes as
  `hex:…` and peer IDs as text. It shows errors with the code and the node's message,
  e.g. `400 args[0].seed: unknown` (9.3).

### 11.1 Admin API

The admin API consists of ordinary application methods with the prefix `admin.`. They are
listed in the manifest, the node assigns their IDs as for all application methods, and the
authorizer checks them according to section 8. An admin gets access e.g. with
`right_prefix("admin.")`. Absent any other choice, the implementations assign the IDs 40
to 54 in the order of the table (`admin.status` 40 to `admin.config.set` 54, without
`admin.privacy.*`), plus `admin.privacy.export` 55 and `admin.privacy.delete` 56,
`admin.roots.info` 83 and `admin.roots.scope` 84 (0.96; 57–65 are assigned to
`node.load.*`, `node.nat.*` and `node.relay.*`, 66–81 to invitations and own devices, 82
to `node.conn.hold`, 90–92 to the DHT); an application MAY choose others. `$describe`
delivers for every admin method `desc`, `args`, for streams `item`, and `result` (7.2);
the schemas are in `vectors/schema.json` (`admin`) and are the same bytes in all
implementations.
`admin.config.set` takes a `struct` with `mode` (`open`/`closed`), `listen`, `limits`
(map with `uint`), `metadata` (`uint`, 0–2), `adminRemote`, `trustGroupsFrom` (list of
root IDs or `null`, 0.95) and `invite` (map, since 0.107); every other key is `unknown`.
`limits` and `invite` change only the specified keys, the others stay; the whole `node.json`
that results is checked (11.4).

| Method | kind | Arguments | Result or items |
|---|---|---|---|
| `admin.status` | 0 | `[]` | `admin-status` (Appendix C) |
| `admin.peers` | 2 | `[live: bool]` | Items: `peer-info` (Appendix C); result: number of items |
| `admin.log` | 2 | `[since: uint, live: bool]` | Items: entries of the audit log (9.3, `audit-entry`) from `since` on (time in ms); result: number of items |
| `admin.roots.ls` | 0 | `[]` | `[* root-id]`: the roots from `node.json`, without the node's own (8.1), including those with a scope (since 0.96; from 0.82 to 0.95 these came as an object) |
| `admin.roots.info` | 0 | `[]` | `[* root-info]` sorted by ID in text form, without the node's own; `scope` only for a root with a scope (8.12, since 0.96) |
| `admin.roots.add` | 0 | `[root-id, ? root-pq-key / null, ? scope]` | `null`, even if the root is already there; `root-pq-key` in profile `pq` (11.4); if the root does not match the profile, `ERROR 400`. `scope` (since 0.96, instead of `groups` from 0.82) applies only to a new root, an existing one stays as it is; a wrong scope `ERROR 400` |
| `admin.roots.scope` | 0 | `[root-id, scope / null]` | `null`; sets the scope (8.12), `null` removes it; `ERROR 404` if the root is not in `node.json`, `ERROR 400` for a wrong scope, with the findings (since 0.96) |
| `admin.roots.remove` | 0 | `[root-id]` | `null`; an invalid root ID gives `ERROR 400` (before 404), `ERROR 404` if it is not in `node.json` |
| `admin.groups.ls` | 0 | `[]` | `[* group]` sorted by name (`group` in Appendix C, 8.4) |
| `admin.groups.set` | 0 | `[name, [* methode], [* präfix]]` | `null`; replaces the group entirely; without methods and prefixes `ERROR 400` |
| `admin.groups.remove` | 0 | `[name]` | `null`; `ERROR 404` if the group is unknown |
| `admin.tokens.ls` | 0 | `[]` | `[* token-ref]` ascending: the node's own tokens as holder |
| `admin.tokens.put` | 0 | `[token-text, ? root-id]` (11.2) | `token-ref`; a rejected token gives `ERROR 400` with the reason (`token rejected: <grund>`); with `root-id`, a token of a root that the node does not trust (since 0.84) |
| `admin.tokens.remove` | 0 | `[token-ref]` | `null`; `ERROR 404` if unknown; also deletes `held/<token-ref>.root` and `.from` (since 0.86) |
| `admin.revocations.put` | 0 | `[eintrag]` | `null` if new or already known; otherwise `ERROR 400` with the reason (invalid, unknown root, expired) |
| `admin.privacy.export` / `.delete` | 0 | `[peer-id]` | `privacy-export` or `privacy-delete` (Appendix C); access or erasure (14.4); an invalid peer ID gives `ERROR 400` |
| `admin.invites.ls` | 0 | `[]` | `[* invite-info]` (Appendix C) sorted by `id`, never the code; without `invite` `[]` (2, since 0.83) |
| `admin.invites.create` | 0 | `[invite-create]` (Appendix C) | `{"id", "text", "expires"}`; errors `ERROR 400` with path, e.g. `args[0].groups[1]: scope` for a group outside `invite.groups`; without `invite` `ERROR 400` (2, since 0.83) |
| `admin.invites.remove` | 0 | `[id]` | `null`; deletes an open invitation; `id` not 16 lowercase hex characters `ERROR 400`, unknown `ERROR 404`, with still valid tokens of a redemption `ERROR 400` (revocation in that case) |
| `admin.invites.revoke` | 0 | `[id, ? peer-id]` | `uint`: number of revocation entries; revokes the tokens of all redemptions or of one and removes them from the record (2, since 0.84); unknown `ERROR 404` `unknown invitation`, peer without a redemption `ERROR 404` `peer did not redeem this invitation`, invalid peer ID `ERROR 400` |
| `admin.invites.pending` | 2 | `[live: bool]` | stream of `invite-pending` (Appendix C), the waiting redemptions (oldest first); with `live`, new and ended ones follow (with `end`); result is the count (2, since 0.85) |
| `admin.invites.confirm` | 0 | `[id, peer-id, ok: bool]` | `null`; confirms or declines a waiting redemption; no matching one `ERROR 404` `no waiting redemption`, otherwise `ERROR 400` with path (2, since 0.85) |
| `admin.invites.accept` | 0 | `[invite-text, ? back-groups: [0*4 name]]` | `invites-accept-result` (Appendix C): the node dials A with its own identity and its own tokens and redeems (2, since 0.84); with `back-groups` and the bit `mutual`, with a counter-token (since 0.85; groups outside `invite.groups` `ERROR 400` `back-groups[i]: scope`). Errors: `400` (text invalid, `invitation for another network`), `503` `inviting node unreachable` or `node cannot dial`, `500` `invalid answer to $invite` or `token of the invitation rejected: <grund>`; errors from A (`403`, `429`, `404`) unchanged; `device` says whether B became an own device of A (since 0.94) |
| `admin.invites.root` | 0 | `[]` | `[root-id, ? root-pq-key]` of the invitation root, for entering at other nodes; without `invite` `ERROR 400` |
| `admin.invites.lost` | 0 | `[peer-id]` | `{"revoked": uint, "waiting": uint}`: reports an own device as lost (2, since 0.94): root removed, redemptions revoked, remaining devices and contacts notified; `waiting` = messages not yet delivered. Not an own device `ERROR 404` `unknown device`, already lost `ERROR 400` `device already lost` |
| `admin.invites.devices` | 0 | `[]` | `[* invite-device-info]` (Appendix C): the own devices with root ID, lost yes/no and number of waiting messages (2, since 0.94) |
| `admin.config.get` | 0 | `[]` | `node-config` (Appendix C): the values from `node.json` with all default values |
| `admin.config.set` | 0 | `[{* tstr => any}]` | `null` |
| `admin.flows.ls` / `.put` / `.remove` | 0 | `[]` / `[flow]` / `[name]` | workflows (section 12), only on flow hosts |
| `admin.flows.runs` | 2 | `[name / null, live: bool]` | Items: runs with duration, result or error and step; only on flow hosts |

- **Reading methods**: `admin.status` reports as `version` the protocol version
  `"alligator/2"` (not that of the library), so that all implementations answer alike.
  `admin.peers` delivers every connection, including that of the caller itself
  (`offene-aufrufe` at least 1); `adresse` is `ip:port` with the IP in the form from 9.3,
  IPv6 in brackets. `admin.status` names under `groups` (0.95) the groups of its own
  tokens in `held/`, sorted, valid as in 13.5 (proof), but against its **own** roots; this
  is only a hint for the operator, because whether a caller recognizes them depends on the
  caller's roots. Without an authorizer the key is missing.
- **Identical answers**: Given the same state, all implementations answer with the same
  CBOR bytes, also with the same codes and messages on errors. The only necessary
  differences are: in `admin.status` `peer-id` and `laufzeit-s`, in `admin.peers` `seit`
  (and `peer-id`, `adresse` of the remote side), in `admin.log` the time and the
  pseudonym (a separate log-key per node).
- **`live`**: After the current state, `admin.peers` is followed by new connections as
  items and closed ones as items with `ende`, `admin.log` by every new entry. Nothing MAY
  be missing between the state and the changes. The stream runs until the caller cancels.
  If it falls more than 1024 items behind (9.2), it ends with `ERROR 429`.
- **Writing methods**: Changes take effect immediately in the authorizer (except
  `admin.config.set`) and go atomically into the files from 11.4. A node performs at most
  one change at a time, so that two admins do not overwrite each other's `node.json`.
- **Roots**: `admin.roots.add` and `.remove` change `roots` in `node.json`; a root with a
  scope is listed there as an object (11.4). A
  removed root takes its tokens out of the authorizer immediately; its file in
  `revocations/` stays in place (11.4) and applies again if the root returns.
  `admin.roots.ls` and `.info` do not show the node's own root (8.1), and `.remove` cannot
  remove it. `admin.roots.scope` writes the entry as text or object (8.12) and takes
  effect immediately; `admin.roots.ls` remains for older tools and shows no scopes.
- **Groups**: `admin.groups.set` and `.remove` rewrite `access.datalog` (11.4). If there
  is no `access` in `node.json`, the node creates `access.datalog` next to `node.json` and
  enters it.
- **Own tokens**: `admin.tokens.*` manages the tokens that the node itself presents as
  holder, not those that peers present to it (`tokens/`). `admin.tokens.put` checks as
  when a peer presents them (8.7, 8.11): pre-check, root known, not revoked, `holder` =
  own peer ID, in profile `pq` the seal. The node stores them in `held/` (11.4), presents
  the selection for the peer (8.7, since 0.97) in every new connection in the HELLO or
  HELLO_R, and sends a new token with `$present` on the open connections to whose
  selection it belongs (0.95). With `root-id` (since 0.84,
  PLANUNG EL16, IE9), instead of "root known" it checks the signature with the key from
  the root ID and, in profile `pq`, `root-pq-key` against its hash and the seal; in
  profile `pq` the root ID must also be `pq`. Reasons: `root`, `holder`, `seal` and those
  of the pre-check; an invalid root ID gives `not a valid root ID`. The authorizer does
  not learn the root in the process.
- `admin.revocations.put` checks the signatures (8.8), stores the entry, takes the
  revocation ID into the authorizer immediately and passes the entry on via
  `$revocations`. This is how a revocation that a root has signed offline gets into the
  network.
- **Settings**: `admin.config.set` changes only `mode`, `listen`, `limits`, `metadata`,
  `adminRemote` and `trustGroupsFrom` (11.4); every other key gives `ERROR 400`.
  `trustGroupsFrom` takes effect immediately and empties the cache of groups (13.5).
  `seed`, `appKey` and `profile` belong to the identity, `roots` and `access` have their
  own methods. `limits` is merged with the previous limits. The new file is checked
  according to 11.4; with an error it remains unchanged, and the response is `ERROR 400`
  with all findings. The change takes effect only after a restart; `admin.config.get`
  already shows the new file. `announce` and `local` are shown only by
  `admin.config.get`: A wrong address would make the node impossible to find or cut off
  local access.
- **Local access**: A node MUST also offer the admin API over a local transport (Unix
  socket, or named pipe on Windows) that only the node's operating system user can
  access. Calls over this transport are permitted without a token (8.1). This way a fresh
  node can be set up, including the first root list. The protection is the same as for the
  file with the seed.
- **Local transport** (normative):
  - **Handshake**: The same handshake with HELLO runs over the local transport as over
    the network (3, 4). The client SHOULD verify the node's peer ID (Noise IK with a
    known static key). This way it notices if another process has occupied the address
    first, and there is no second path through the call layer.
  - **Address** as multiaddr (2): `/unix/<pfad>`. On Windows, `/unix/\\.\pipe\<name>` is
    the named pipe; when dialing, the leading `/` is dropped.
  - **Rights**: Every call over the local transport is permitted, as without access
    control (8.1), also in closed mode (8.10, no deadline) and for `admin.roots.*` and
    `admin.config.set` (the takeover protection applies only over the network). Own tokens
    (`held/`), revocations and the audit log apply as usual.
  - **Access** (MUST): only the node's operating system user. On Unix, a socket with
    permissions `0600`. On Windows, a named pipe with an access control list only for the
    SID of this user (`D:P(A;;GA;;;<SID>)`) and without clients over the network
    (`PIPE_REJECT_REMOTE_CLIENTS`); the client SHOULD open with
    `SECURITY_IDENTIFICATION`. If an environment cannot set the access control list
    (Node.js), it MAY use the default list, which allows other users only to read: The
    node sends only once the client has written (Noise IK, the initiator begins).
  - **Double start**: If the address is already occupied, starting the local transport
    MUST fail (Windows: first instance with `FILE_FLAG_FIRST_PIPE_INSTANCE`). A socket
    file behind which nobody is listening is a leftover and MAY be removed.
  - **Address** (default): Windows `\\.\pipe\alligator-<peer-id als Text>`, otherwise
    `node.sock` in the folder of `node.json` (11.4). Two nodes with the same seed
    therefore cannot listen locally at the same time on Windows.
  - Local connections have no IP address: `admin.peers` shows the text `local` as
    `adresse`, the audit log `ip: null` (9.3). They do not count towards the per-IP limits
    (`connectionsPerIp`, `handshakeRate`, 9.2): Only the node's user can reach the local
    transport, and a tool opens a new connection for every command. `connections` and
    `handshakes` still apply.
- **Takeover protection**: `admin.roots.*` and `admin.config.set`
  decide who can get rights at all. By default they MUST be reachable only over the local
  transport. Over the network only with `adminRemote: true`
  (11.4), and then only with a token that names the method individually with `right("…")`.
  `right_prefix`, `group_right` and `group_prefix` are not sufficient for this. The
  authorizer enforces this itself: For these methods, without `adminRemote` every call
  over the network counts as rejected (`ERROR 403`), with `adminRemote` only the first
  policy from 8.5 (`right($m)`). The protection does not apply over the local transport.
  Tokens of a root with a scope never reach these methods (8.12).

### 11.2 Text format for tokens

So that a token can reach the holder by file, chat or QR code:

```
token-text = "alt1" ‖ base32(CBOR [token-bytes, ? seal, ? root-pq-key])
```

base32 as for the peer ID (RFC 4648, lowercase, without padding; when reading, case does
not matter). The array is the same one that `$token` delivers (8.11).

- Profile `classic`: only `token-bytes`, about 520 characters (with one restriction 780).
- Profile `pq`: with seal and root key just under 9 000 characters. `root-pq-key` MAY be
  absent if the recipient already has the key (from an earlier token of the same root or
  from setting up the root); then it is about 5 800 characters. If the key is absent and
  the recipient does not know it, the recipient fetches it with `$token`.
- Both are too large for a QR code. For that, `token-bytes` suffices; the recipient
  fetches seal and key from the issuer or from a peer with `$token`.

### 11.3 Key file of the root

Like a node, a root has a 32-byte seed. From it the Ed25519 key and, in profile `pq`, the
ML-DSA-65 key are derived (8.1). The file is encrypted with a passphrase:

```
root-file = {"v": 1,
              "kdf": ["argon2id", salt: bstr .size 16, m-kib: uint, t: uint, p: uint],
              "nonce": bstr .size 24,
              "ct": bstr}           ; XChaCha20-Poly1305(key, nonce, CBOR geheim)
geheim     = [? seed: bstr .size 32, ? mldsa-xi: bstr .size 32]
```

- Default for Argon2id: 64 MiB, 3 passes, parallelism 1 (in Node with noble about 0.5 s).
  Passphrases SHOULD have at least 12 characters.
- When reading, a tool MUST reject KDF parameters that are too large before computing:
  at most 4 GiB (`m-kib` ≤ 4 194 304), `t` ≤ 16, `p` ≤ 8. Otherwise a foreign file could
  demand any amount of memory.
- **Revocations of the root**: The tool keeps all signed entries (8.8) in a file next to
  the key file (`<datei>.revocations`, CBOR sequence), checks them when reading and
  derives the next `seq` from them. If an older backup is restored, it MUST first fetch
  the entries from the network (`$revocations`), so that `seq` is not assigned twice. The
  file is public, but belongs to the backup of the root.
- If the Ed25519 part is on a YubiKey, `seed` is absent, and the file contains only
  `mldsa-xi`. YubiKeys cannot do ML-DSA.
- Roots SHOULD sign on a machine without a network. Tokens, seals and revocations are
  carried across as files (11.2, 11.1 `admin.revocations.put`).
- A tool with a UI (e.g. `alligator ui`) MAY keep an unlocked root in memory, but MUST
  forget it again after a period without use (the app: 15 minutes) and MUST NOT store the
  passphrase. The key stays in the process that signs; a web UI receives only public
  information (root ID, profile, `root-pq-key`).

### 11.4 Configuration of a node

So that `alligator` can set up nodes in all languages alike, all implementations read the
same file `node.json` in the same way. Test vectors:
`vectors/config.json` (Appendix B). The Rust library outputs a JSON Schema (draft-07)
from the same rules (`node_config_schema`, for editors); it is informative, the check
according to this section remains authoritative.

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

| Key | Required | Default | Rule |
|---|---|---|---|
| `v` | yes | – | exactly 1 |
| `seed` | yes | – | path of the seed file |
| `appKey` | yes | – | 1 to 256 bytes UTF-8 (4) |
| `profile` | no | `pq` | `pq` or `classic` |
| `listen` | no | `[]` | multiaddr text `/ip4/…`, `/ip6/…`, `/dns/…`, `/dns4/…` or `/dns6/…`, followed by `/tcp/<port>`; since 0.87 then optionally `/ws` or `/tls/ws` and then optionally `/http-path/<pfad>` (3.1). An entry with `/tls/ws` (also written as `/wss`) needs `ws.tls` (otherwise `conflict` on this entry). `/ip4/0.0.0.0/…` listens only on IPv4, `/ip6/::/…` only on IPv6 (since 0.79, PLANUNG J1); for both families two entries, gladly with the same port |
| `announce` | no | `null` | addresses of the node's own record (2): list of multiaddr texts (subset from 2), at most 16, none twice; `null` = the public ones from `listen`. In `admin.config.get`, not in `.set` |
| `mdns` | no | off | mDNS on the LAN (2, since 0.100): `true` = `{"answer": true, "ask": true}`, `false` or missing = both off, or an object with `answer` (answer queries for the blinded ID) and `ask` (ask itself when a connection is needed; after a search without an answer, no further one for the same peer for 10 min, after a network change, 13.1, immediately again); missing parts `false`. Errors `mdns` `type`, `mdns.<k>` `unknown`/`type`; `ask` with `metadata: 2` is an error `conflict` at `mdns`. `admin.config.get` always shows the object; not in `.set` |
| `connect` | no | on | Connection manager (13.1, since 0.100): `true` or missing = `{"pkarr": true, "lookup": true, "punch": true, "keep": []}`, `false` = the manager searches for nothing and dials only hints of the application (since 0.102; waiting times and limits still apply), or an object with `pkarr` (look at the relays under `pkarr`, never at metadata level 2), `lookup` (`$lookup` at up to three connected peers, relays first), `punch` (hole punching on its own, since 0.108; takes effect only with `"nat": {"punch": true}`) and `keep` (permanent peers, since 0.102: at most 16, each a peer ID in text form or a ticket `alg1…`, no peer ID twice, not the own one); missing parts as with `true`. Errors as for `nat`; `keep` not a list or an entry not text `type`, invalid `format`, twice `duplicate`, more than 16 `range`, the own peer ID at start. `admin.config.get` shows the object or `false`; not in `.set` |
| `pkarr` | no | `[]` | At most 8 URLs of pkarr relays (`http://` or `https://`, then a host; at most 256 characters, visible ASCII without `?` and `#`); empty = pkarr off (2, 14.2). With `metadata: 2` an error (`conflict`). In `admin.config.get`, not in `.set` |
| `roots` | no | `[]` | root IDs in text form (8.11) or objects `{"id", "scope"}` with a scope (8.12, since 0.96; the form `{"id", "groups"}` from 0.82 is an error `unknown`), no ID twice, not even in both forms; in profile `pq` none from `classic`. Errors with path: `roots[i]` `type`; `roots[i].id` `missing`/`format`/`profile`/`duplicate`; `roots[i].scope` `type`; unknown key `roots[i].x` or `roots[i].scope.x` `unknown`; `roots[i].scope.prefixes[j]` or `…groups[j]` `format`/`duplicate`, more than 32 `range` |
| `mode` | no | `closed` | `closed` or `open` (8.10) |
| `metadata` | no | `1` | metadata level 0–2 (5.3); bits 0–1 of the features in the HELLO |
| `access` | no | `null` | path of `access.datalog` (8.4); `null` = no local group rights |
| `limits` | no | 9.2 | object with the limits below |
| `adminRemote` | no | `false` | `true` or `false`: `admin.roots.*` and `admin.config.set` also over the network (11.1) |
| `trustGroupsFrom` | no | `null` | From which roots the node believes groups (13.5, since 0.95): `null` = from all roots it trusts; otherwise a list of root IDs in text form (8.11), none twice, profile rules as for `roots`; empty = from none. Error `trustGroupsFrom` `type` or `trustGroupsFrom[i]` `format`/`duplicate`. An entry that is not listed under `roots` (nor is the node's own key) is allowed, but counts for nothing; `node check` warns about it, and about several roots without `trustGroupsFrom`. In `admin.config.get` and `.set` |
| `local` | no | `null` | local transport (11.1): `null` = default address, path (relative to `node.json`; on Windows with `\\.\pipe\` at the beginning) or `false` = off |
| `load` | no | `false` | `true` or `false`: offer `node.load.get` and `node.load.watch` (13.5, 14.2). In `admin.config.get`, not in `.set` |
| `nat` | no | `true` | NAT assistance and hole punching (13.2, 13.4): `true` (all), `false` (nothing) or individually `{"observe", "dialback", "punch"}` with `true`/`false` each, missing entries `true` (since 0.78, PLANUNG Y1–Y5). `observe` offers `node.nat.observed`, `dialback` `node.nat.dialback`, `punch` `node.nat.punch` and `node.nat.sync` and permits hole punching. In the checked configuration always as an object. In `admin.config.get`, not in `.set` |
| `portMapping` | no | `false` | `true` or `false`: ask the router via UPnP-IGD to forward the node's own port (13.2), only for the IPv4 addresses from `listen`. In `admin.config.get`, not in `.set` |
| `relay` | no | `{"serve": false, "use": []}` | object; `serve`: offer `node.relay.*` to peers with the right; `use`: at most 4 relay addresses `…/tcp/<port>/alg-relay/<peer-id>`, none twice, at which the node holds a reservation (13.3; also over WebSocket, 2). In `admin.config.get`, not in `.set` |
| `ws` | no | `{"origins": [], "trustedProxies": [], "tls": null}` | object (3.1, since 0.87); missing entries get the default. `origins`: at most 64 origins `http://` or `https://` with host and optional port, without path, none twice, or exactly `["*"]`; empty = no browser. `trustedProxies`: at most 16 IP addresses or prefixes (`a.b.c.d/n`, `ip6/n`), none twice. `tls`: `null` or `{"cert": pfad, "key": pfad}` with PEM files, both not empty. More precisely since 0.88: host as in 2 (DNS name, IPv4 or `[IPv6]`), port 1–65535 without a leading zero, prefix length 0–32 or 0–128 without a leading zero; entries remain as written, and "twice" means identical text (the node likewise compares `Origin` as text, 3.1). In `admin.config.get`, not in `.set` |
| `proxy` | no | `null` | HTTP proxy for outgoing connections (3.1, since 0.87): `null` = from the environment variables `HTTPS_PROXY`/`HTTP_PROXY` with `NO_PROXY`, `false` = none, or `http://host:port` (visible ASCII, at most 256 characters; host and port as for `ws.origins`, since 0.88 explicitly without user and without path). In `admin.config.get`, not in `.set` |
| `hw` | no | `null` | equipment for `node.load.*` in the form `hw` from 13.5 (points a power of two times 25); not an object: `type`, unknown key in it: `unknown` with a path like `hw.cpu.smt`, every other error `format` on `hw`. In `admin.config.get`, not in `.set` |
| `invite` | no | `null` | invitations (2, since 0.83): `null` = off, otherwise `{"groups": [1*16 name], "confirm": false}`: the groups that invitations may grant (scope of the invitation root), and whether every redemption must be confirmed. Errors as for roots with a scope, with the paths `invite.groups` and `invite.groups[i]`; `confirm` not a bool `type`; other key `unknown`; not an object `type` on `invite`. In `admin.config.get`, not in `.set` |

| Limit | Default | Range | | Limit | Default | Range |
|---|---|---|---|---|---|---|
| `connections` | 1024 | 1–1 000 000 | | `bufferedBytes` | 8 388 608 | 65 536–2^30 |
| `connectionsPerPeer` | 4 | 1–1024 | | `tokensPerPeer` | 8 | 1–64 |
| `connectionsPerIp` | 16 | 1–65 536 | | `tokenSize` | 4096 | 256–65 536 |
| `handshakes` | 64 | 1–65 536 | | `tokenBlocks` | 8 | 1–64 |
| `handshakeRate` | 10 | 1–10 000 | | `datalogFacts` | 1000 | 1–100 000 |
| `idleTimeoutS` | 300 | 0–86 400 (0 = never) | | `datalogIterations` | 100 | 1–10 000 |
| `inboundCalls` | 64 | 1–4096 | | `datalogTimeMs` | 5 | 1–1000 |
| `admissionS` | 10 | 1–60 (deadline until admission, 8.10) | | `handlerTimeoutS` | 300 | 0–86 400 (0 = never; maximum duration, 4) |
| `dials` | 8 | 1–256 (concurrent connection attempts, 13.1; since 0.101) | | `dialsPerIp` | 10 | 1–1000 (attempts per minute and target IP; since 0.101) |
| `keyFetchesPerIp` | 10 | 1–10 000 (fetches of static keys per minute and IP, 4.1; since 0.101) | | `holds` | 256 | 0–65 536 (open `node.conn.hold` in the node, 13.1; 0 = none; since 0.102) |

- **Strict**: Unknown keys, also in `limits`, are errors; this way typos are noticed.
  Missing values get the default.
- **Numbers**: Whole numbers within the range. `1.0`, `1e3` and `6.4e1` count as whole
  numbers, because JavaScript does not distinguish them from `1`, `1000` and `64`.
- **Addresses**: IPv4 only in dotted notation without leading zeros, IPv6 according to
  RFC 4291 without a zone (`%eth0` depends on the machine), DNS names made of labels with
  `A–Z a–z 0–9 -`. Port 0–65 535 without leading zeros; 0 means "chosen by the system".
- **Paths** (`seed`, `access`, `ws.tls.cert`, `ws.tls.key`) are relative to the folder of
  `node.json`.
- **Seed file**: exactly 64 hex characters, trailing whitespace allowed. Tools create it
  with permissions `0600` and never overwrite an existing one. On Unix, a node SHOULD
  warn at startup if other users are allowed to read it.
- **Key on first start** (since 0.110): If the seed file is missing when a node starts and
  everything else is free of errors, the node creates it with a random seed (`0600`, never
  over an existing one; if a second start is faster, that one's seed applies) and reports
  this to the application (`newKey`), which SHOULD show it: It is a new peer ID, and for a
  node that already existed, its folder is missing. If the file cannot be created, or if it
  exists but is invalid, it remains an error. Tools that only read `node.json`
  (`node check`, tickets) do not create one and report `seed` `missing`.
- **Errors**: A node checks everything before starting and reports all errors at once,
  each with path (`limits.tokenSize`, `roots[2]`) and code (`missing`, `type`, `range`,
  `format`, `unknown`, `duplicate`, `profile`, `conflict`), sorted by path. With an error
  it does not start.
- The node's own key implicitly belongs to the roots (8.1) and is not listed in `roots`.
- **Roots with a scope** (since 0.82): `groups` has 1 to 16 group names (8.3, not empty),
  none twice. Errors: `id` or `groups` absent, `missing`; not a string or not a list,
  `type`; empty or too long list, `range`; invalid name, `format`; duplicate name,
  `duplicate`; other key in the object, `unknown`; an entry that is neither a string nor
  an object, `type` on `roots[i]`. `id` and `groups` are checked independently: An entry
  with faulty `groups` also counts for `duplicate` and `profile` (on `roots[i]`). The
  checked configuration contains the root ID in lowercase and `groups` unchanged.
- **Token store** (SHOULD, 8.7): Presented tokens are kept in the subfolder `tokens/` next
  to `node.json`, one file per token. Name: `token-ref` as 32 lowercase hex characters.
  Content: the CBOR of the response of `$token`
  (`[token-bytes, ? seal, ? root-pq-key]`). Writing is done via a temporary file and
  renaming. When reading, the node MUST check the hash and delete an entry that does not
  match. Upper bound as for the token cache (9.2); eviction is by last use, at startup by
  the modification time of the files.
- **Revocation store** (SHOULD, 8.8): Entries are kept in the subfolder `revocations/`
  next to `node.json`, one file per root. Name: `root-id` as lowercase hex characters.
  Content: CBOR `[höchste seq, [* eintrag], lückenlose seq]`, entries in ascending order
  of `seq`. An older file with two elements counts as gapless up to 0 (the node queries
  everything anew once).
  Writing is done via a temporary file and renaming. The file is not trusted: At startup
  the node checks every entry again (8.8) and deletes expired ones; before every query it
  deletes expired ones again.
- **Audit log** (SHOULD, 9.3): subfolder `audit/` next to `node.json`. Per day (UTC) one
  file `JJJJ-MM-TT` with the entries as a CBOR sequence (`audit-entry` one after another),
  appended. The log-keys (14.3) are kept in `audit/keys` as CBOR
  `[* [beginn-ms: uint, key: bstr .size 32]]`. To truncate, a file is rewritten via a
  temporary file and renaming. When cleaning up, the node reads every daily file up to the
  first broken entry and rewrites it without the broken remainder; if nothing is
  readable, it deletes it.
- **Own tokens** (SHOULD, 11.1): Tokens that the node presents as holder are kept in the
  subfolder `held/` next to `node.json`, name and content as in `tokens/`. At startup it
  loads them and checks the hash as there. A token of a foreign root (invitation, since
  0.84) has next to it `held/<token-ref>.root` with the root ID in text form (11.2) and a
  line end; this file is not a token. A token from an invitation also has
  `held/<token-ref>.from` with `<peer-id> <unix-s>` and a line end: the inviting node in
  text form and when the token arrived (since 0.86, 2, PLANUNG IR5). The node then renews
  it; without `.from` (e.g. after `admin.tokens.put`) it does not. Since 0.94, the lines
  `devices <peer-id> …` (the other devices of the inviting node) and `lost <peer-id> …`
  (those reported by them as lost) optionally follow, each separated by a space
  (2, PLANUNG IG3, IG8).
- **Invitations** (since 0.83, 2): subfolder `invites/` next to `node.json` with
  `root.seed` (seed of the invitation root) and one file `<id>` per invitation
  (`invite-record`, Appendix C), since 0.94 also `devices` (`invite-devices`, Appendix C:
  the own devices and the messages still to be delivered; missing or broken = none). Other
  names in it are not records. At startup with `invite`, the node loads the invitation
  root after its own root and before `revocations/`, so that the revocations of that root
  are loaded.
- **Writing by the node** (11.1): `node.json` is written via a temporary file and
  renaming, indented with tabs; the order of the keys and the whitespace MAY change in
  the process. `access.datalog` is rewritten entirely, comments and the order of the lines
  are not preserved. Whoever changes one of the files by hand while the node is running
  SHOULD restart it afterwards; if the node writes in between, the last writer wins.
- **Startup** (SHOULD): A node accepts connections only once its access control is
  complete, in this order: authorizer with the roots from `roots` and its own root (8.1),
  local group rights from `access`; then load `revocations/` for all these roots (8.8) and
  take the revocation IDs into the authorizer; then `tokens/` and `held/`.
  Files in `revocations/` for a root that is no longer listed in `roots` stay in place,
  but are not loaded (in case the root returns); they are deleted after `until` like all
  entries.
- **ML-DSA keys of the roots** (profile `pq`): `roots` contains only root IDs. A node takes
  the public ML-DSA-65 key (`root-pq-key`, 8.11) from the first valid token of the root or
  from `admin.roots.add` and stores it as `roots/<root-id hex>.pq` next to `node.json`.
  Until then it cannot check revocations of this root and rejects them with `root`.
  `admin.roots.add` with `root-pq-key` for an already known root that still lacks the key
  MUST adopt the key immediately and check the waiting entries, not only at the next
  startup.
  At startup it reads the `.pq` files before loading `revocations/`. If one is missing,
  the stored entries of this root remain unchecked (the file is not overwritten) and are
  checked as soon as the key is known; their revocation IDs then go into the authorizer
  immediately, even before the token that brought the key admits a peer.
- **Local transport** (11.1): A node from `node.json` additionally listens on the address
  from `local`, without a value on the default address (Windows
  `\\.\pipe\alligator-<peer-id>`, otherwise `node.sock` next to `node.json`). With `false`
  it does not listen locally; `alligator` then connects only over the network.
  An empty path is `format`, another type `type`. `local` is in `admin.config.get`, but
  not in `admin.config.set` (otherwise a mistake could cut off local access).
- `admin.config.get` delivers these values, `admin.config.set` checks according to the
  same rules (11.1).

### 11.5 Updates and startup of the app

The desktop app (`alligator ui`) fetches updates itself; they are signed like revocations
(8.8) by a **release root**, an ordinary root file (11.3). It SHOULD be a separate root,
not the root of a network.

- **Manifest**: `update-payload` (Appendix C) with root ID, version `MAJOR.MINOR.PATCH`,
  date (Unix seconds), text and, per target (`windows-x86_64`, `macos-aarch64`,
  `linux-x86_64`, …), address, SHA-256 and size of the installer. Signed like a
  revocation: `classic` `COSE_Sign1` with Ed25519, `pq` `COSE_Sign` with Ed25519 and
  ML-DSA-65; `external_aad = "alligator/2 update"`. A revocation is therefore not an
  update and vice versa. At most 64 KB, installer at most 256 MB.
- **Trust anchor**: root ID and, in profile `pq`, the ML-DSA key of the release root
  (which MUST match the root ID). Built in at build time (`ALLIGATOR_UPDATE_URL`,
  `ALLIGATOR_UPDATE_ROOT`, `ALLIGATOR_UPDATE_ROOT_PQ_KEY`) or set in the app from the
  file of `alligator release trust` (`update.json` in the app's configuration folder; it
  takes precedence over the built-in one).
- **The app accepts an update only** if the signature matches the trust anchor, the
  version is strictly greater than its own (no downgrade) and the downloaded installer
  has exactly the size and SHA-256 from the manifest. Otherwise it installs nothing.
  Because the signature secures the content, `http://` or a local path (share on the LAN)
  suffices; `https://` comes with TLS. Whoever controls the connection can only withhold
  updates, not forge them.
- **Installing** (Windows): The app stops the started nodes, starts the NSIS installer
  with `/P /UPDATE /R` (passive, as an update, restart afterwards) and exits. Elsewhere it
  opens the installer for the user.
- **Signing**: `alligator release sign --version 1.2.3 --installer [ziel=]datei…
  [--base-url http://…/]`, check with `release show`, trust anchor with `release trust`.
- **Start at login** can be switched off and is off by default: Windows value `Alligator`
  under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, macOS a LaunchAgent, Linux
  an entry in `~/.config/autostart`. Started this way (`--autostart`), the app shows only
  the icon in the notification area. It starts nodes with "Start with the app" („Mit der
  App starten“; list `autostart-nodes.json` in the configuration folder) on every start.
- **Child processes**: Engines that `alligator run` or the app starts as separate
  processes (`node`, `go`) end with them, even after a crash (Windows: job object with
  `KILL_ON_JOB_CLOSE`; Linux and macOS to follow).

## 12. Workflows (optional, not yet decided)

> **Status:** This section is a draft. Whether a flow system makes sense is still
> open. Workflows only build on top of the protocol and change nothing in the
> wire format; an implementation of Alligator v2 is not REQUIRED to offer them. If a
> flow system is built, this section applies.

A **workflow** ("flow") combines methods that already exist in the network into a new
method. For its callers it is an ordinary method. A node with a flow engine, the
**flow host**, executes it by calling the methods of other nodes itself. The wire
protocol stays unchanged for this.

```
Caller ──CALL flow.bestellung──▶ Flow host ──CALL lager.reservieren──▶ Node A
                                     │     ──CALL preis.berechnen───▶ Node B
       ◀──────DONE (result)──────────┘
```

### 12.1 Flow document

```
flow = {"name": tstr,                    ; the method is then called flow.<name>
        "kind": 0..3,
        ? "desc": tstr,
        "args": schema, "result": schema, ; as in 7.2
        ? "item": schema, ? "input": schema,
        "steps": {+ step-id => step},
        "result-expr": cel,               ; result of the flow
        ? "layout": any}                  ; positions in the editor, not part of the hash
step = {"call": [[+ peer-id], methode: tstr],
        "args": cel,                       ; must yield an array
        ? "if": cel,                       ; execute the step only if true
        ? "each": cel,                     ; for each element of a list or of the input stream
        ? "out": bool,                     ; results become items of the output stream
        ? "timeout-ms": uint, ? "retry": 0..5,
        ? "fallback": cel}                 ; substitute value if the step fails
step-id = tstr                             ; letters, digits, _
cel     = tstr                             ; expression in CEL
```

- The flow is encoded deterministically (5.4); `flow-hash =
  BLAKE2s-256(Bytes ohne "layout")[0..16]` is its version.
- **Expressions** are written in **CEL** (Common Expression Language). CEL is not
  Turing-complete, runs sandboxed and has a cost limit. Available are:
  `args` (arguments of the flow), `steps.<id>.result`, `steps.<id>.items` (items of an
  output stream, as a list), `item` (inside `each`), `input` (input stream,
  only in `each`) and `caller` (peer ID of the caller as bytes).
- **Order**: A step depends on all steps that its expressions use via
  `steps.<id>`. Cycles are an error. Independent steps run in parallel.
- **Target**: The peer IDs in `call` are tried in order. The next one is
  tried if the connection fails or the call ends with 404, 429, 500 or
  502.
- A flow with kind 2 has at most one step with `"out": true`.

### 12.2 Deployment

- The admin sends the flow to the flow host with `admin.flows.put`. The host MUST check it
  before storing it: schema, cycles, CEL expressions compilable, limits (12.4).
- The host then offers it as method `flow.<name>`. It gets a new ID
  (appended at the end, 7), the manifest gets a new hash, `$describe` the schemas of the
  flow. If a flow is replaced, it keeps its ID.
- A flow MUST NOT call `$` methods, `admin.` methods or `flow.` methods.
  This prevents loops across several hosts and the misuse of a flow
  for administration. Nested flows are planned for a later version.

### 12.3 Rights

- **Calling the flow** needs an ordinary right at the host, e.g.
  `right("flow.bestellung")`.
- **The flow** calls the methods with the identity of the host. For this the host needs
  a token with exactly these rights (**flow token**). The admin derives them from the
  flow at deployment and has the token issued by the root, with
  `right(...)` for each called method and a restriction to the target nodes:
  `check if node($n), {hex:…, hex:…}.contains($n);`.
- Whoever may call the flow thereby triggers the methods behind it, but only in the way
  the flow prescribes (like a stored procedure). Tools MUST show at
  deployment which rights a flow passes on in this way.
- Calling onward in the name of the original caller would only be possible with
  third-party blocks (Datalog v3.2). These are not permitted in v2.0 (8.2). Instead, the
  host MUST record every run together with the caller in the audit log.

### 12.4 Execution and limits

- If a step fails and has no `fallback`, the flow ends with `ERROR`: the code of
  the step for 4xx, otherwise 500; the message names the `step-id`.
- If the caller cancels (499), the host MUST cancel all running sub-calls with
  499.
- Limits per run (recommendations, section 9.2): 100 steps, 60 s run time,
  16 concurrent sub-calls, 8 MB of intermediate data, 10 000 cost units per
  CEL expression. If one is exceeded, the run ends with `ERROR 500`.
- A run lives only as long as the call. Long-running workflows with stored
  state, triggers by schedule and custom code in steps are planned for later
  versions.

## 13. Connection setup, NAT traversal and load balancing

These building blocks build on top of the protocol: calls, streams, tokens and
address records. They need no new frame types.

### 13.1 Connection manager

Every implementation SHOULD offer a connection manager. The application only names
a peer ID; the manager finds the addresses, establishes the connection, keeps it and
re-establishes it. It belongs to the running node: All connections of the node, its own and
accepted ones, are in one pool per peer ID; which of them is preferred is defined in 5.2.

| TS | Go | Rust | What it does |
|---|---|---|---|
| `nodeConnect` | `NodeConnect` | `node_connect` | returns the preferred connection to a peer ID or establishes one; optionally with addresses as hints and a deadline of its own |
| `nodeCall` | `NodeCall` | `node_call` | the same, and over that connection a call (kind 0) by name |
| `nodeDial` | `NodeDial` | `node_dial` | dials only the given addresses, without a search, without the waiting time and without the limits for attempts; the connection goes into the pool |
| `onPeer` | `OnPeer` | `on_peer` | option when starting the node: reports every change of a peer's state |

- **Course** of `nodeConnect`:
  1. If there is a preferred open connection (5.2), it is the result at once.
  2. If a setup to this peer is already running, all wait for that same one. At most one
     runs per peer.
  3. If the waiting time after a failed setup is still running and there are no new hints,
     the error `backoff` comes at once (below).
  4. Otherwise the manager asks all sources at the same time and dials as soon as the first
     address is there. The whole setup has a deadline of 15 s.

  It fails if there is no address, if all attempts fail, if the deadline expires or if a
  limit for connections is reached (`limit`, 9.2).
- **Sources** (since 0.100). All start immediately and do not wait for each other; every
  address enters the running race as soon as it is there:
  1. hints: addresses that the application specifies, or those from a ticket under
     `connect.keep`,
  2. the address book (2),
  3. mDNS, only with `mdns.ask` (11.4), at most 3 s; sparingly according to 2,
  4. pkarr at the relays from `pkarr`, only with `connect.pkarr` and not at metadata
     level 2, at most 5 s per relay,
  5. `$lookup` (7.1), only with `connect.lookup`, at up to 3 connected peers: first the
     relays from `relay.use`, then the oldest connections, never over the local transport,
     at most 5 s per peer. A record that is found goes into the address book.

  Addresses from the address book, pkarr and `$lookup` are filtered like other peers'
  addresses (2), hints are not.
- **Race** (since 0.100, "Happy Eyeballs" according to 2, with addresses added while it is
  running): Addresses not yet started wait in five classes; the smaller one comes first:

  | Class | Addresses |
  |---|---|
  | 0 | direct hints, in their order |
  | 1 | LAN: all non-public ones, including loopback and local paths |
  | 2 | the remaining direct ones |
  | 3 | via a relay to which a connection is already open |
  | 4 | via other relays |

  In classes 1 to 4, IPv6 comes first, then IPv4 and IPv6 alternate. Attempt i starts
  250 ms after attempt i−1, or immediately if none is running any more. An attempt via a
  relay starts at the earliest 500 ms after the first direct one. The first complete
  handshake wins.
- **Sharing the relay connection**: For a path via a relay, the manager uses an open
  connection to this relay, including that of the reservation (13.3). If it has to open one
  specifically for this, it closes it gracefully (`$goaway`, reason 0) as soon as the last
  inner connection over it ends.
- **First message**: On every connection that it dialed itself, the node calls `$manifest`
  right after the handshake. It needs it for calls by name anyway, and a responder in closed
  mode may then send frames and fetch the tokens instead of dropping the connection after the
  deadline (4, 8.10).
- **States** of a peer, as named by `onPeer` and `admin.status` (`keep`, Appendix C):

  | State | Meaning |
  |---|---|
  | `idle` | no connection, no setup, no waiting time |
  | `connecting` | no usable connection, a setup is running |
  | `direct` | the preferred connection is direct |
  | `relayed` | the preferred connection runs via a relay |
  | `punching` | like `relayed`, and hole punching (13.4) is running |
  | `backoff` | the last setup failed, the waiting time is running |
  | `closing` | the last connection is being wound down (6.6), there is no other one |
- **Reconnecting**: The waiting time between attempts to the same peer grows
  exponentially (1 s, 2 s, 4 s … at most 5 min) with ±20 % randomness. After a success
  it starts again at 1 s. It starts after a failed setup, not after the end of a
  connection. While it runs, the manager does not dial this peer: whoever needs the peer
  gets the error `backoff` with the remaining time at once, without network traffic. New
  hints lift it (since 0.101): an address of the application that was not part of the
  last attempt, a record of the peer with a higher `seq`, or a network change (since
  0.109). Every connection to this peer also ends the waiting time, no matter which side
  dialed. A cancellation by the application, the stopping of the node and `limit` do not
  count as a failed setup.
- **Retrying calls**: `nodeCall` retries exactly once and only after `421` (6.4), because
  then the handler certainly did not run; the retry goes over another connection. Open calls
  of a broken connection end locally with `502` (5.1) and are not retried: The manager does
  not know whether the handler ran. That decision is up to the application, e.g. according
  to `"idempotent": true` in `$describe` (7.2).
- **Permanent peers** (since 0.102): The manager establishes the peers from `connect.keep`
  (11.4, peer ID or ticket whose addresses are hints) at start and keeps them. If the
  connection ends without `$goaway` or after idleness (reason 1), it re-establishes it after
  1 s ±20 %, after `$goaway` for another reason at once. `$goaway` because of a limit
  (reason 3) counts as a failed setup; after it, the manager re-establishes the connection
  as soon as the waiting time is over. Nobody has to ask. Relays from `relay.use` are kept
  by the node as long as it holds a reservation with them (13.3); the connection of the
  reservation comes from the manager, and if it goes away (`$goaway`, e.g. as a duplicate
  connection after 5.2), the node reserves again at once over the preferred one. All other
  connections are created on demand and close after the idle timeout (9.2).
- **Holding without bytes** (since 0.102): So that the other side does not close a held
  connection after its idle timeout, the holder calls **`node.conn.hold`** (ID 82,
  kind 2, `[]`, no items, result `null`). The call stays open until one side ends it or
  says `$goaway`; under 9.2 an open call means the connection is not idle. It triggers no
  `$ping` (5): when idle, nothing goes over the connection; a dead peer is noticed by the
  keepalive of the transport, a hung program only by the next real call. `node.conn.hold`
  needs no right (like `node.nat.*`), in closed mode only after admission (8.10). At most
  one per connection and `limits.holds` (default 256) in the node, otherwise `ERROR 429`;
  then the manager holds without it and re-establishes after idleness.
- **Direct instead of relay** (since 0.108): If a path via a relay wins during setup, the
  direct attempts that have already started keep running until their handshake deadline; if
  one succeeds, it is preferred, and the connection via the relay ends with `$goaway`
  (reason 4). If the preferred connection to a peer is one via a relay, the node is the
  initiator on it and the other side offers `node.nat.punch`, the manager starts hole
  punching (13.4) on its own, provided that `"nat": {"punch": true}` and
  `"connect": {"punch": true}` apply. Only the initiator triggers it, so that the two sides
  do not both punch at the same time. If it fails (3 attempts), the node waits 30 min with
  this peer, after every further failure twice as long up to at most 24 h, without
  randomness. For a permanent peer that stays connected via the relay, the next try comes on
  its own once this time is over, for others with their next connection via a relay. A
  network change and a success with the peer reset the waiting time. Behind symmetric NAT, a
  node thus tries it about once a day per peer after the first day.
- **Switching off** (since 0.102): With `"connect": false` the manager searches for no
  addresses: it takes an existing connection or dials only the hints of the application.
  There are no permanent peers then, and it does not trigger hole punching on its own.
  Waiting times, limits, `$goaway` and the reservations at relays (13.3) still apply.
- **Network change** (since 0.109): The node reads the addresses of its interfaces every
  30 s, without network traffic. A change is a different set of addresses (the order does
  not count) that still holds at the next reading, or the loss of all direct connections
  over the network within 5 s (at least two, without `$goaway`). Then: a new own record with
  a higher `seq`, even with the same addresses; re-check the reachability immediately (13.2,
  until then `unknown`); publish to pkarr again; waiting reservations at relays at once, with
  the shortest waiting time; reset all waiting times (including those of hole punching and of
  the mDNS search); re-establish permanent peers at once, even alongside an open connection.
  mDNS responses state the current addresses anyway. Existing connections stay as long as
  they are alive; the new ones replace them according to 5.2. Whatever is switched off stays
  silent. So that a flapping network does not trigger a chain of reconnects, the node acts at
  most once per hold-off period: 60 s after a change, doubled with each further one up to
  30 min, after another 30 min without a change 60 s again.
- Limits in section 9.2 (concurrent attempts, attempts per target IP).

### 13.2 Checking reachability

A node SHOULD know whether others can reach it directly, and publish only addresses
that work.

1. **Port mapping**: The node MAY ask the router for a port forwarding via UPnP-IGD,
   NAT-PMP or PCP. Since 0.76 (PLANUNG D7) only with `"portMapping": true` (off by
   default, because it changes the router) and only via UPnP-IGD: external port = own
   listening port, duration 1 h, renewed after 30 min, searched again 5 min after a failure,
   deadline 5 s per request. The external address is a candidate for the check (E2) and
   enters the record only after the dial-backs. On shutdown the node deletes the
   forwardings (`stop_node` in Rust, `CloseNode` in Go, `close` in TS; `alligator run`
   on Ctrl+C). NAT-PMP and PCP later: A.3 lacks a Rust library for this, and the
   standard libraries do not provide the router's address. Port mapping applies only to
   IPv4 (since 0.79, PLANUNG J4): For IPv6 the node does not ask the router for an
   opening (no PCP pinhole, no UPnP-IGD `AddPinhole`), because it opens the port to the whole
   Internet and hole punching behind an IPv6 firewall usually succeeds (13.4); whoever
   needs a node to be permanently reachable opens the port in the router by hand.
2. **`node.nat.observed`** (ID 59, kind 0, `[]` → `multiaddr / null`): returns the
   address from which the caller's connection comes, as the node sees it:
   `/ip4/…/tcp/…` or `/ip6/…/tcp/…` (IPv4 in IPv6 as `ip4`); over the local
   transport `null`. Over WebSocket the address of the TCP connection, behind a proxy from
   `ws.trustedProxies` `null` (port unknown, 3.1). With arguments `400`.
3. **`node.nat.dialback`** (ID 60, kind 0, `[multiaddr]` → `bool`): The called node
   dials the address with its own identity and attempts a handshake to
   the caller's peer ID (in profile pq with retrieval of the static key, 4.1),
   deadline 5 s. `true` if it succeeds; it then closes the probe immediately without
   calling anything.
   - Only `ip4` or `ip6` with `tcp` are allowed, otherwise `ERROR 400` (no DNS: the name
     could point somewhere else).
   - The called node MUST refuse (`ERROR 403`) if the IP of the address is not the IP
     from which the call comes; over the local transport always. Otherwise the method
     could be misused to have other people's machines dialed.
   - At most 4 tests per minute and caller, the same address at most once, and
     at most 4 at the same time in the node (9.2), otherwise `ERROR 429` (0.72: a node with IPv4
     and IPv6 or several ports needs several tests per helper). Counting happens only after the checks; `400` and `403`
     consume nothing.
4. The node asks at least 3 different peers. The majority decides:
   **public** (publish direct addresses), **private** (reserve a relay,
   publish the relay address) or **unknown** (both). In detail (0.72, PLANUNG E1–E5):
   - **Helpers** are connected peers whose manifest contains `node.nat.dialback`, one
     per peer ID. The node checks as soon as there are 3 helpers for the first time, then every
     30 min, after the result `unknown` already after 5 min, after a network change (13.1)
     immediately. Without connections it asks nobody (0 bytes).
   - **Candidates** (at most 8): the public TCP addresses of its own record and
     every public IP from `node.nat.observed` with every own TCP port of the same
     family on which the node listens (the observed port belongs to the outgoing
     connection and does not count; family since 0.79, PLANUNG J6).
   - The node asks all helpers (at most 8) for `node.nat.observed`. For each candidate,
     up to 3 helpers call `node.nat.dialback` at the same time (deadline 10 s), and only those
     that see it from the candidate's IP; the others would answer with `403`.
     If fewer than 2 helpers see it from this IP, the candidate is not checked (since
     0.79, PLANUNG J5: a node with IPv4 and IPv6 is connected to some helpers over one
     family and to others over the other). 2 times `true`: reachable; 2 times
     `false`: not reachable; otherwise undetermined. Errors do not count. State: `public` if
     a candidate is reachable; `private` if at least one was checked and all
     checked ones are not reachable; otherwise `unknown`.
   - **Record**: without `announce`, the previous addresses minus the unreachable ones,
     plus the reachable candidates (at most 16). With `announce` the record stays
     as configured. `admin.status` shows `reach` and `addresses` (Appendix C).

The `node.nat.*` methods may be called by every admitted peer (8.10), without a right of its own;
likewise `node.invite.renew` (2, since 0.86), `node.devices.*` and `node.invite.gone` (2, since
0.94; they check the caller themselves).
A node offers them as long as `"nat"` in `node.json` does not switch them off (11.4: entirely with
`false` or individually with `observe`, `dialback`, `punch`); otherwise they are missing from the manifest
(`404`). The switches only control what the node offers and does itself; it may always ask others
for its own address. Up to 0.70 they were called `nat.*` and `relay.*`; since 0.64, however,
only names with `admin.` and `node.` belong to the node (7.1), so all
methods from 13.2–13.4 carry the prefix `node.` (PLANUNG N1).

### 13.3 Relay

A publicly reachable node MAY serve as a relay if `node.json` contains
`"relay": {"serve": true}` (11.4); otherwise the three methods are missing (`404`). Default IDs
63, 64 and 65 (61 and 62 are for `node.nat.punch` and `node.nat.sync`).

| Method | kind | Arguments | Items or result |
|---|---|---|---|
| `node.relay.reserve` | 2 | `[]` | Items: `[conn-id: uint, von: peer-id]` for each connection request; the call stays open as long as the reservation is valid |
| `node.relay.connect` | 3 | `[ziel: peer-id]` | Items in both directions: `bstr` with the bytes of the inner connection |
| `node.relay.accept` | 3 | `[conn-id]` | as `node.relay.connect` |

```
A ──relay.connect(B)──▶ Relay ──Item [conn-id, A]──▶ B   (B keeps relay.reserve open)
                        Relay ◀──relay.accept(conn-id)── B
A ◀═══════ inner Alligator v2 connection, end-to-end encrypted ═══════▶ B
```

- The relay joins the two duplex calls and passes the items on unchanged.
  The items of a duplex call together form a **byte stream** in the sense of
  section 3. Over it runs a **complete inner Alligator v2 connection** with
  its own handshake (A is initiator), PQ protection and padding. The relay sees only
  encrypted bytes, their sizes and times, and who is connected with whom.
- **Reservation**: one per peer ID; a new one replaces the old one, which ends with `DONE` (result
  `null`), likewise after 1 h (9.2). The node renews it. The **first item**
  `[0, Peer-ID des Inhabers]` confirms the reservation (since 0.74); conn-id 0
  never occurs otherwise.
- If the target has no reservation or does not accept within 10 s,
  `node.relay.connect` ends with `ERROR 503`; to oneself with `ERROR 400`.
- `node.relay.accept` accepts only a request to one's own reservation, and only once;
  otherwise `ERROR 404` (does not reveal whether the number exists).
- **Forwarding**: Items MUST be `bstr`, otherwise `ERROR 400`. If one side ends (`DONE`
  of its input, cancellation, error, connection gone), the other ends too: normally with
  `DONE` and `null`, otherwise with `ERROR 503`.
- **Byte stream**: The sides cut their bytes into items of at most 16 KiB. An
  **empty `bstr` ends one direction** (half-close like FIN in TCP), so that graceful
  close (6.6) also works over the relay. Whoever has sent their end and received that of
  the other side closes their input with `DONE`. The relay passes empty items on.
- **Inner connection**: The target accepts it like one over TCP (limits from 9.2,
  admission, rights, audit), but without an IP address and without the trust of the local
  transport: `node.nat.observed` answers `null`, `node.nat.dialback` `ERROR 403`.
  Liveness (4) applies inside as well as outside.
- `node.relay.*` needs a right at the relay (e.g. `right_prefix("node.relay.")`), because a
  relay costs bandwidth.
- A node uses only relays from its configured list (14.2). A relay
  stores no connection logs, only counters without peer IDs (14.3).
- A node behind NAT SHOULD send TCP keepalives on the connection to the relay
  (recommended every 60–120 s) so that the NAT mapping does not expire. This costs about
  80–160 KB per day, only for this connection.
- **Relay address** in the address record: `<Multiaddr des Relays>/alg-relay/<Peer-ID des
  Relays>`, with the multiaddr protocol code `0x300003` (private use). The target is
  the peer ID of the record.
- Overhead per inner packet: about 25 bytes (item header and outer frame).

**Using relays** (since 0.74, PLANUNG U1–U8):
- `node.json` lists under `"relay": {"use": [...]}` at most 4 relay addresses (11.4).
  The node holds a reservation at each of them as long as it is not considered **public**
  (13.2: in the states `private` and `unknown`); if it becomes public, it ends them.
- The connection for this comes from the connection manager (13.1, since 0.102): an open one
  to this relay or a new one (peer ID from the address, own tokens from `held/` with
  `node.relay.reserve` and `node.relay.accept`). If the reservation ends after 1 h, through
  replacement or because the connection says `$goaway`, it reserves again immediately, over
  the connection that is then the preferred one; after errors (including `403`) after 10 s,
  then doubling the delay up to 5 min, each with ±20 % randomness.
- It treats accepted connections like incoming ones over TCP; `admin.peers` shows
  `relay` as the address.
- **Record**: Without `announce`, the direct addresses (13.2) are followed by the addresses of the
  relays with a held reservation, at most 16 in total. With `announce` the
  record stays as configured.
- **Dialing** via a relay address: connection to the relay, `node.relay.connect` with the
  peer ID of the target, inside it the inner connection. Several inner connections share the
  connection to the relay; it is closed only if it was opened specifically for this (13.1).
  The dialer passes its own tokens for the relay.

### 13.4 Hole punching

If both peers are behind NAT, they first connect via a relay. Over the inner
connection they then try a direct one; the connection manager starts this on its own
(13.1, since 0.108):

1. A calls `node.nat.punch` at B (ID 61, kind 0, `[[* multiaddr]]` → `[* multiaddr]`):
   A sends its candidates, B answers with its own. A measures the round-trip time `RTT` while doing so.
2. A sends `node.nat.sync` as `NOTIFY` (ID 62, kind 4, `[]`). B immediately dials all
   candidates of A, A waits `RTT/2` and then dials all of B's; deadline 5 s.
3. Both dial from the port on which they listen (TCP simultaneous open, with
   `SO_REUSEADDR`, on Unix also `SO_REUSEPORT`; the listening socket gets it as well).
4. On every new connection A is the Noise initiator and B the responder, regardless of whether it
   arose through simultaneous open, through A's dialing or on listening: If A's
   listening socket accepts a connection from one of B's candidates during the attempt,
   it goes to the attempt. B treats every new connection like an incoming one over TCP
   (9.2). The first complete handshake wins, A closes the others. After that,
   new calls go directly; the relay connection ends according to 5.2 with `$goaway`
   (reason 4) as soon as it is empty. After 3 unsuccessful attempts it stays with the relay.

Rules (since 0.75, PLANUNG P1–P9):
- Both methods without a right like the other `node.nat.*` (13.2), but only over a
  connection without an IP address (relay); over TCP `403`. Offered by nodes with `"nat"` and `punch`
  on (default) and at least one TCP address to listen on. With `"punch": false` the node
  does not attempt hole punching itself either (error "not ready" („nicht bereit“)).
- **Candidates**: at most 8 per side, only `ip4`/`ip6` with `tcp`: the own listening
  addresses (for `0.0.0.0`/`::` those of the interfaces) and every observed
  public IP (13.2) with every own port. Without multicast, link-local, unspecified
  addresses and port 0; **loopback only if the node itself listens only on loopback**, so that
  nobody can make a node dial its local services. An empty list, more than 8
  entries or other forms give `400`.
- **Limits**: per caller at most 3 `node.nat.punch` per minute, in the node at most 4
  running attempts, otherwise `429`. `node.nat.sync` is valid only within 10 s after the
  last `node.nat.punch` of the same caller over the same connection, otherwise it is
  discarded.
- **Triggering** (since 0.108): The connection manager triggers it on its own (13.1). An
  application can also do it itself, with `nodeHolePunch` (TS), `HolePunch` (Go) or
  `node_hole_punch` (Rust) for a connection via a relay. It then sets
  `"connect": {"punch": false}`, so that the two do not try the same peer at the same time.
  `admin.peers` shows the direct connection as `out`. A running node establishes the
  connection via the relay with its own identity and its own tokens (`node_dial`, `NodeDial`,
  `nodeDial`, since 0.76); `admin.peers` shows it as `out` too.
- **B knows its public IP** (since 0.76, PLANUNG D5): If B has no observed
  address yet, it asks its connections with `node.nat.observed` before answering
  `node.nat.punch` (deadline 2 s). Otherwise B behind NAT would lack the candidate through which A
  reaches it.
- `node.nat.sync` is a `NOTIFY` and, like all `node.nat.*`, needs no right; this applies
  to `NOTIFY` too (8.5). Found in 4b.6: Previously B silently discarded the `sync` because the
  authorizer rejected it, and never dialed.
- If a node listens on `0.0.0.0`, it listens only over IPv4 (in Go `tcp4` instead of `tcp`;
  `tcp` listens on both there and reports `[::]`, then the IPv4 candidates are missing); on
  `::` only over IPv6 (since 0.79, `IPV6_V6ONLY`, also without hole punching, 11.4).
- On Windows, `SO_REUSEADDR` on the listening socket allows other local
  programs to occupy the same port. The node therefore sets it only with `punch` on;
  the Noise handshake protects the connections anyway.

**Dial-only mode** (since 0.77, PLANUNG X1–X7): If an implementation cannot share a port
between listening and dialing (TS: `node:net`, verified with Node 24 on Windows:
`EADDRINUSE`; `reusePort` exists only for listening and not on Windows),
it dials from its own free port X without a listener, a new one per attempt:
- Before `node.nat.punch` (as A) or before answering it (as B), it establishes from X a
  probe connection to a helper: to the relay of the connection, otherwise to a peer that
  it dialed itself over TCP (at most 3, deadline 2 s). There it calls
  `node.nat.observed` and closes the probe; the answer is the public address of X.
- Candidates: first the public address of X, then the observed public IPs
  with X (many NATs keep the port), the interfaces with X, after that the listening
  addresses as above; rules as above, at most 8.
- It dials all targets from X at the same time and repeats a refused dial (RST) every
  200 ms until the deadline. On Windows only one connection at a time goes out from a
  port; there it dials one after the other, public targets first.
- Roles, winner and limits as above. Connections from the other side to the own
  listening ports go to the attempt while it runs; after that A closes them until the
  deadline, so that no half handshake is left hanging.
- This works with endpoint-independent NAT that silently drops foreign SYNs (most
  home routers). On loopback simultaneous open does not work (the kernel answers immediately with
  RST); there the connection arises via the listening addresses.

**IPv6** (since 0.79, PLANUNG J1–J8): A router without NAT with a stateful firewall
(only what belongs to an existing connection gets in) behaves during hole punching like
endpoint-independent NAT that silently drops foreign SYNs: The outgoing SYNs of both sides
open the return path, simultaneous open succeeds, address and port stay the same. The
protocol stays unchanged.
- Candidates for `::` are the addresses of the interfaces (global and ULA, without
  link-local, loopback and multicast; Rust takes the source address that the system chooses for a
  global destination) and every observed public IPv6 with every own IPv6 port.
  Only public ones go into the record (13.2); ULA is `lan` (2).
- Privacy addresses (RFC 8981): Outgoing connections use the source address that the
  system chooses, usually the temporary one; the helpers see the same one, and the node dials
  from it during hole punching (it binds only the port). If it changes, 13.1 "Network change" applies.
- Mixed candidates: Each side dials every candidate of the other side from its address
  of the same family (or from X); if it has none, it skips the candidate. The first connection with
  a complete handshake wins, regardless of family. In dial-only mode TS searches for X on
  `::`, so that the port is free in both families.
- No automatic opening of the firewall (13.2). If it drops everything incoming, it stays
  with the relay.

With symmetric NATs (e.g. many mobile networks) hole punching usually does not succeed;
it stays with the relay. Implementations that cannot do it use only the relay and
answer `node.nat.punch` with `404`. With port mapping (13.2), a node behind a
suitable router is directly reachable even without hole punching.

### 13.5 Load balancing

If several nodes offer the same method, the application MAY call them by name instead of by
a peer ID. A balancer at the caller selects the provider; there is no central load
balancer.

- **Only on request** (decided 2026-12-21): The normal case is the direct call to
  the peer ID or the connection that the application specifies; load balancing never changes
  anything about that. It takes effect only if the caller explicitly requests it for this
  call, and is only intended for methods that several providers perform
  equivalently (computing, rendering, searching). Methods that have to go to a specific
  counterpart (e.g. calling a person, a message to a device) are
  always called directly.
- **Both work**: Whether direct or balanced is decided by the caller on each call,
  not by the method. The same method can be called once directly on a specific node and
  once balanced.

- **Providers**: from a configured list per service and from the manifests of the
  peers to which the node has been connected (cache by hash, 7). A provider counts only
  if its manifest has the method in the required type (kind). Because a name proves
  nothing (7.1), the application MAY restrict the choice to the configured list
  (`only`, 0.65).
- **In the libraries** (0.65): separate functions alongside the direct call, since that one
  is given a connection: `createBalancer`, `balancedCall`, `balancedNotify`,
  `balancedSource`, `balancedSink`, `balancedDuplex`, `balancerCandidates` and
  `closeBalancer` (Go `NewBalancer`, `BalancedCall` …; Rust `create_balancer`,
  `balanced_call` …). Options per call: `needs` (replaces `must`, `should` and
  `important` from `$describe` individually), `mode` (`cost` default, `roundRobin`, `key` with
  `key`) and `idempotent` (replaces the value from `$describe`). `needs` and `idempotent`
  come from the `$describe` of the first provider in peer ID order that states them. Per
  connection the balancer asks `$describe` once (whose duration counts as RTT) and follows
  `node.load.watch`, if offered, with one watch per connection for all balancers;
  for a new provider, the first call waits at most 1 s for its first
  report. Own open calls are the open calls on the connection without the
  watch. It measures the duration until `DONE` only for kind 0. No suitable provider: `503`
  (with required groups the message names them). Further options of the balancer (0.95):
  `must` (baseline for each of its calls) and `trustGroupsFrom` (see Groups and
  zones below). `closeBalancer` (graceful since 0.111) closes only the connections that the
  balancer dialed itself: `$goaway` with reason 0, at most 2 s for running calls, then
  gracefully (6.6); it returns once they are closed. Connections of the application or of the
  node stay open.
  A cancellation by the caller counts for no provider; `502` counts as a
  connection error, `504` as a timeout. `providerState` (Go `ProviderState`, Rust
  `provider_state`) names the state of a provider in the balancer (`ok`, `paused`,
  `probe`, `avoid`), e.g. for tools (0.66). The option `onChoose` (Go `OnChoose`,
  Rust `on_choose`) is called with every chosen provider before the attempt; on
  success, the last one named has answered (0.67).
- **Command** (0.66): `alligator node call <methode> [arg…] --balance` balances across
  several nodes: each `--node node.json` (local), each `--target` file from
  `node connect` and `--peer …`; without any, the remembered target. Options `--mode
  cost|roundRobin|key`, `--key`, `--needs json`, `--idempotent` and `--repeat n`.
  Instead of a call, `--candidates` shows the ranking (peer, tier, `cost`, `f`,
  `open/max`, free CPU, RAM and bandwidth) and the omitted providers with the reason. A
  node that is not reachable is reported and omitted; if none is reachable,
  the command ends with an error. The values appear only in the output and are
  stored nowhere (14.2).
  **Groups** (0.95): `--group a,b` adds an inner list to `must.groups` (comma =
  one of them; repeated = and), e.g. `--group org:klinik-nord,org:klinik-sued --group
  zone:de`. The connections get an authorizer with the roots from `--root
  <root-id|datei.id>` (repeatable) and from the `roots` of each `--node` file; if all of these
  files set `trustGroupsFrom`, their union applies, which can be restricted with
  `--trust-groups-from <root-id|datei.id>` (repeatable). Without a root and with groups in the
  needs, the command reports that groups cannot be checked; with more than one root
  without a restriction, it names the roots that confirm groups. `--candidates` shows the
  column `groups` (`?` not checkable, `–` none), `node status` the groups from
  `admin.status`.
- **App** (0.67): For a method, the app shows on request the candidates across all
  connected nodes, ranked as in a balanced call, with free values, rough
  hardware, `cost` and RTT as well as the omitted nodes with the reason. Toggles for
  `important` and custom needs (JSON) replace the needs from `$describe` only for
  this view and the next call. "Call balanced" („Verteilt aufrufen“) (kind 0, by waiting time or
  round robin) names the node that answered; calling directly remains the normal case.
  Every candidate and every node card with `node.load.*` is colored by utilization:
  used is `1 − frei/Ausstattung` (CPU and GPU in %, RAM against `hw.ram`, bandwidth
  against `hw.net.up`) and `open/max`; below 50 % green, below 80 % yellow, otherwise red; the
  bottleneck among `important` (and always `open`) decides. The app polls every 5 s
  and keeps only the last value, no history (14.2).
  **Zones** (0.95): The app's connections check groups against the roots that the app
  itself has created or unlocked (it remembers their IDs), not against
  `admin.roots.ls` of the connected node, because that would mean trusting the very node one
  wants to check. Every candidate shows its groups, zones (`zone:…`) separately, and as the
  reason "group missing" („Gruppe fehlt“) or "not checkable" („nicht prüfbar“) (the app knows no root). Fields
  "Groups (must)" („Gruppen (muss)“) and "Groups (preferred)" („Gruppen (bevorzugt)“) (comma = one of them, semicolon = and);
  when signing a token, a field "Zones" („Zonen“) (sets `group("zone:…")`); the
  node card shows the zones from `admin.status`.
- **Reporting free capacity and hardware**: Every provider SHOULD report how much
  capacity it has free, and MAY report which hardware it has:

  | Method | kind | Result or items |
  |---|---|---|
  | `node.load.get` (ID 57) | 0 | `load` with `hw` |
  | `node.load.watch` (ID 58) | 2 | Items: `load`, as soon as a value changes noticeably (below), at most every 5 s; `hw` only in the first item and when it changes |

  ```
  load = {? "cpu": 0..100,    ; free CPU in % (across all cores, 10 % steps); omit without measurement (0.63)
          ? "ram": uint,      ; free memory in MB (rounded down to 64 MB); omit without measurement (0.64)
          ? "net": uint,      ; free outbound bandwidth in KB/s (estimated); omit without hw.net (0.64)
          "open": uint,       ; running calls of the application across all connections (below)
          "max": uint,        ; limit for open calls per connection (6.5, limits.inboundCalls)
          ? "gpu": 0..100,    ; free GPU in % (10 % steps), only with a GPU
          ? "vram": uint,     ; free VRAM in MB (rounded to 256 MB), only with a GPU
          ? "hw": hw}         ; hardware, see below

  hw = {? "cpu":  {"cores": uint, "score": uint},   ; points per core, 100 = reference
        ? "ram":  uint,                              ; total in MB, rounded to 1024 MB
        ? "gpu":  [* {"vram": uint,                  ; MB, rounded to 1024 MB
                      "score": uint,                ; 100 = reference
                      "api": [* tstr]}],             ; "cuda", "rocm", "metal", "vulkan", "webgpu"
        ? "net": {"up": uint, "down": uint}}         ; uplink/downlink in KB/s
  ```

  The IDs are a default as with `admin.*`; the caller takes them from the manifest.
  The prefix `node.` belongs to the node (7.1).
  **Measuring** (0.64): Free CPU is the share of idle time of all cores since the last
  measurement (the baseline advances at most once per second), rounded down to 10 %; free
  memory is the system's available memory (e.g. `MemAvailable` on Linux),
  rounded down to 64 MB. The provider estimates the free bandwidth as the configured
  uplink capacity `hw.net.up` minus what it has sent since the last measurement,
  not below 0, rounded down to 10 % of `hw.net.up`. What a node cannot measure, it
  omits (`cpu`, `ram`; `net` without `hw.net`; the reference does not measure `gpu` and `vram`).
  Values are rounded coarsely because they are metadata. `open` counts the running incoming
  calls of the application across all connections; protocol methods (`$…`), the methods of
  the node (`admin.…`, `node.…`, including the load query itself, open `node.load.watch` and
  holds), NOTIFY and the node's own outgoing calls do not count (since 0.105).
  **Noticeably** for `node.load.watch`: The first item comes immediately and with `hw`; after that the
  node checks every second and sends if 5 s have passed since the last item and
  `cpu` or `gpu` has changed by at least 10 percentage points, `ram`, `net` or `vram` by at least
  10 % of the last sent value, `open` by at least 10 % of `max` (at least 1)
  or `max` at all, or if a value is added or drops out.
  **Points** are performance classes and MUST be powers of two times 25 (25, 50, 100,
  200, 400, …). They come from the node's configuration or from a short
  benchmark run at startup. Model names and serial numbers are never reported. A node
  MAY omit `hw` entirely or partially; missing data counts as 100 points, without
  a GPU. `hw` is valid as long as the connection exists; a new report replaces it entirely.
  A reader skips fields it does not know (from a later version). `node.load.*` may only be called by an admitted peer that has the right for
  at least one application method at the provider; the provider MAY restrict this further.
  In detail (0.64): The node does not check `node.load.*` solely via `right("node.load.get")`; the
  call is allowed if the peer may call the method itself or at least one
  application method of the node (ID from 8, not `admin.*`, not `node.*`), checked with
  empty arguments; otherwise `403`. At most one `node.load.watch` per connection (9.2).
  Cost: `hw` about 40–80 bytes once per connection; when idle 0 bytes, otherwise a
  small item at most every 5 s.
- **Privacy of load reports** (0.62): Utilization and hardware of a device
  that belongs to a person (e.g. a phone) are personal data via the peer ID
  (14.1). Therefore a node reports `node.load.*` only if it explicitly offers it
  (key `load` in `node.json`, default `false`, 11.4); otherwise `node.load.get` and
  `node.load.watch` are missing from the manifest and answer with `404` like any missing method. Servers and compute nodes that are to be called in a balanced way
  switch it on. The caller MAY use the values only for selection: in
  memory at most as long as they are valid (30 s), not into the audit log, not to
  disk, not passed on. Tools show them live and keep no history.
- **Needs of a method** (optional in `$describe`, 7.2):

  ```
  needs = {? "must":    requirement,   ; hard limit
            ? "should":  requirement,   ; soft limit
            ? "important": [* resource]} ; what decides the selection; default ["cpu"]
  requirement = {? "cpu":  {? "cores": uint, ? "score": uint, ? "free": 0..100},
                 ? "ram":  uint,                                   ; free in MB
                 ? "gpu":  {? "vram": uint, ? "score": uint, ? "api": [* tstr], ? "free": 0..100},
                 ? "net": {? "up": uint, ? "down": uint},          ; free in KB/s
                 ? "groups": [+ name] / [+ [+ name]]}              ; proven groups (0.95)
  resource = "cpu" / "gpu" / "ram" / "net"
  ```

  Providers that do not satisfy `must` are never chosen. Providers that do not satisfy `should`
  get a turn only if no other one fits. For `"api"`, one of the
  named interfaces is enough. If a value is unknown (no report or older than 30 s),
  a requirement on hardware (`cores`, `score`, `vram`, `api`, `net.down`;
  `net.down` is compared with the downlink `hw.net.down`) counts as not satisfied, one on
  free values (`free`, `ram`, `net.up`) as satisfied. A requirement on the GPU demands
  evidence that there is one (`hw.gpu` not empty or a fresh `load.gpu`).
  **Later extensions** (0.63): Keys in a requirement that a reader does not
  know count as not satisfied under `must` (the provider is not chosen; safe
  if the key is a privacy rule) and are skipped under `should`;
  unknown resources in `important` are skipped, unknown keys at the
  top level are ignored. A wrong type for a known key remains an
  error. This way, for example, groups can be added as a need without a new protocol version. The application MAY
  override the needs on the call (e.g. `call("image.render", args, {important: ["gpu"]})`).
  The form from 0.8, `{? "cpu": 0..100, ? "ram": MB, ? "net": KB/s}`, remains valid and
  means the same as `{"should": {"cpu": {"free": …}, "ram": …, "net": {"up": …}}}`.

  Examples by type of peer:

  | Peer type | Example method | `needs` |
  |---|---|---|
  | Graphics / AI | `image.render` | `{"must": {"gpu": {"vram": 8192, "api": ["cuda", "vulkan"]}}, "important": ["gpu"]}` |
  | Compute | `video.encode` | `{"should": {"cpu": {"cores": 8}}, "important": ["cpu"]}` |
  | Memory / cache | `cache.find` | `{"must": {"ram": 16384}, "important": ["ram"]}` |
  | Network / files | `file.upload` | `{"should": {"net": {"up": 10000}}, "important": ["net"]}` |
  | All together | `simulation.start` | `{"must": {"gpu": {"vram": 4096}, "ram": 32768}, "important": ["gpu", "cpu", "ram"]}` |
  | Small and fast | `status` | no `needs` |

- **Groups and zones** (0.95, PLANUNG 4e.6): A balanced call MAY go only to providers
  that prove membership in a group, e.g. so that personal data is processed only in `zone:ch` or
  `zone:eu`.
  - **Zone = group**: A zone is an ordinary group (8.3, 8.4); `zone:` before the
    name is only a recommendation, so that people and the app recognize zones. The
    whole name is checked, byte for byte, without any hierarchy: `zone:eu` includes neither
    `zone:de` nor `zone:ch`; a node that counts for several zones gets each as a
    separate group. Recommended: location with a lowercase ISO 3166-1 country code (`zone:ch`,
    `zone:de`; subdivisions per ISO 3166-2, `zone:de-by`), jurisdiction (`zone:eu`, as
    needed e.g. `zone:eu-ok` for "data may go there under the GDPR"; what falls under
    it is decided by the root at issuance), organization with `org:` (`org:klinik-nord`),
    other roles without a prefix (`rechenfarm`). `:` only separates type and value; unlike
    `.` in methods, it does not form prefixes. No names of persons (8.3).
  - **Form**: `groups` under `must` and `should`. A list of names means "at least
    one of them" (`["zone:ch", "zone:eu"]`); a list of lists means "one from each inner
    list" (`[["org:klinik-nord", "org:klinik-sued"], ["zone:de"]]`). At most 8
    inner lists, each with 1–16 names, at most 16 in total, names as in 8.3; duplicate names
    in an inner list are ignored. Empty, empty inner list, mixed, nested
    deeper, too many, not text or an invalid name: error `format` at
    `needs.must.groups` or `needs.should.groups`.
  - **Proof**: Groups of a provider count **only from tokens** that it presents as holder
    (HELLO or HELLO_R and `$present`, 8.7) and that pass all checks on presentation
    at the caller: signature of a root that the **caller** trusts, revocation,
    in profile `pq` the seal, `holder` = peer ID of the provider authenticated
    via Noise. Only `group` facts with exactly one `string` term in the
    authority block count, read without evaluation from the Protobuf like `holder`; a name that
    violates 8.3 does not count. A token proves its groups only if its checks are
    satisfied now: The caller evaluates it with the facts `peer(Anbieter)`, `node(eigene
    ID)`, `time(jetzt)`, without `method`, `kind`, `arg` and without `access.datalog`, with
    the policy `allow if peer($p), holder($p);` and the limits from 9.2. An expired
    token or one restricted to methods therefore proves nothing. The result per provider
    is the union over its tokens, sorted. Never counted are statements by the provider
    (`$describe`, `hw`, `load`, `node.json`, record), local group rights and tokens
    that the caller itself holds.
  - **Caching**: The caller MAY keep the groups per peer for up to 60 s; a
    new token of the peer clears its entry, a new revocation clears all, and with the last
    connection of the peer the entry is dropped. An evaluation that hits a run limit
    proves nothing and is not stored.
  - **Which roots**: The default is all roots that the caller's authorizer
    trusts (8.1). `trustGroupsFrom` in `node.json` (11.4) and as an option of the balancer
    (Go `TrustGroupsFrom`, Rust `trust_groups_from`) restricts them; the option can only
    restrict the list from `node.json` further (intersection). Empty means: no root
    confirms groups. If the caller trusts several roots without a restriction,
    tools point this out, because each of them can assign groups; roots with a scope (8.12)
    do not count for this. From a root with a scope, only the groups of its scope count.
  - **Connections need an authorizer**: Only a connection with `access` fetches and
    checks the tokens of the remote side; a client without a node passes `connect`/`dial` an
    `access` with the desired roots. The balancer takes it from the connection and,
    for a new connection, waits until the tokens from the remote side's HELLO are loaded
    or have failed (`helloTokens`, Go `HelloTokens`, Rust `hello_tokens_loaded`;
    at most 1 s as for the first load report). Without proof (no token, no `access`,
    not valid) `groups` is not satisfied, under `must` as under `should`; unlike
    with free values, "unknown = satisfied" never applies here. `Candidate` has `groups` (absent
    = not checkable).
  - **Application baseline**: The balancer option `must` (Go `Must`, Rust `must`)
    applies to each of its calls in addition to the needs; for `groups`, the inner
    lists of both apply together. Neither per-call `needs` nor `$describe` replaces them. Because
    `needs` from `$describe` comes from the provider itself, `groups` from there count only as an
    addition: **The caller MUST set a privacy rule**, as a baseline or in the
    `needs` of the call, e.g. `createBalancer({ conns, must: { groups: ["zone:ch",
    "zone:eu"] } })`.
  - **No fallback**: If no provider satisfies `must.groups`, the call ends with `503`,
    even after pauses, `429` or retries. Whoever wants a fallback writes the
    group under `should`: `{"must": {"groups": ["zone:eu-ok"]}, "should": {"groups":
    ["zone:ch"]}}` means "only where the GDPR permits it, preferably in Switzerland".
  - **Older versions**: Callers before 0.95 choose no provider for `groups` under `must`
    (unknown key), and under `should` they ignore it. A provider only needs
    a token in `held/`; with more than 8 own tokens it belongs among the first 8
    (9.2).

- **Selection (default)**:
  1. **Filter** by `must` (with the balancer's baseline) and by state
     (paused or avoided after `429`, see Failures). If no provider remains,
     the call ends locally with `503`. In the ranking, omitted providers get the
     reason `groups` if they miss `must.groups` (checked before `must`), otherwise `must`. The rest
     fall into **tiers**: 0 satisfies `should`, 1 misses `should`, 2 is at its limit
     (`open ≥ max` according to its report). Only the best occupied tier is chosen from.
  2. **Score** with the **expected waiting time**:

     ```
     cost = RTT + d × (open + 1)                            ; smaller is better
     d    = 50 ms / min(8; max(0,05; f))                    ; estimated duration of a call
     f    = min over r in "important" of power(r)           ; the bottleneck decides
     power("cpu") = cpu/100 × cpu.score/100
     power("gpu") = gpu/100 × gpu.score/100                 ; best suitable GPU, without: 0
     power("ram") = min(1; ram / needs.ram)                 ; without needs: ram / 8192
     power("net") = min(1; net / needs.net.up)              ; without needs: net / 10240
     ```

     Without `"important"`, `["cpu"]` applies; with 100 points this is the formula from 0.8.
     If `load` is unknown, `power("ram") = power("net") = 0,5` applies. The need for RAM
     or `net.up` is the larger of `must` and `should`.
     The caller counts `open` itself as well (its own open calls at the provider) and
     takes the larger value of its own count and the report, because reported values are always
     somewhat outdated. Reports older than 30 s count as unknown (then
     `cpu = 50`, `gpu = 50`, 100 points). For streams with a lot of data (kind 1–3) the
     caller additionally prefers the provider with which it last measured the highest
     throughput.
  3. **Measure instead of believing**: The caller SHOULD keep, per (provider, method), the actual
     duration until `DONE` as a moving average (the first value is the start,
     after that `neu = alt + 0,2 × (Messung − alt)`). From 5 measurements on it replaces `d`.
     A provider that reports too much capacity is thus rated correctly after a few calls;
     the upper limit of 8 for `f` limits the advantage until then.
  4. **Draw two at random**, weighted by `max(0,05; f)`, and take the one with the smaller
     `cost`. The randomness prevents all callers from overrunning the same
     "best" provider at once. In detail (so that implementations can be checked with
     vectors): sort the providers of the best tier by peer ID bytes; the first
     random number u₁ ∈ [0, 1) draws the first, u₂ draws the second among the rest (the
     provider at which the running sum of weights exceeds u × total weight); on
     equal `cost` the first wins. If there is only one, it is taken.

  The formula is a recommendation; the choice takes place only at the caller and need not
  be the same in all implementations. The libraries in TS, Go and Rust compute
  identically and are tested with `vectors/balance.json` (selection, reading, failures,
  retrying, average).
- **Other methods** (selectable): **round robin** over the best tier, sorted by peer ID,
  weighted according to configuration, and **fixed by key** (rendezvous hashing over
  a value that the application specifies: the provider with the largest
  BLAKE2s-256(key as UTF-8 ‖ peer ID) is chosen; the same key lands at the same
  provider, and if one drops out, only its keys move).
- **Failures**: After 3 errors in a row (connection error, `500`, `502`, `503`,
  timeout) a provider is paused for 30 s and then tested with a single
  call; if that fails, another 30 s, if it succeeds, the provider counts normally again.
  During the test call it is still considered paused. After `429` it is avoided for 5 s.
  `421` (6.4) says nothing about the provider, only about the connection: It counts neither as
  an error nor as a success (since 0.111). If the test call ends without saying anything about
  the provider (`421`, cancellation by the caller, `notify` without a response), the next call
  is the test call.
  Any other outcome resets the error count.
- **Retrying at another provider**: if the call was certainly not executed
  (no connection, `421`, `429`, `404`), otherwise only with `"idempotent": true`.
  At most 2 retries within the deadline of the call. A stream is only
  retried as long as no `ITEM` has arrived yet. In detail (0.65): `source` waits for
  the first item or the end, so that an immediate rejection can be run elsewhere;
  `sink` holds back the first item until it has been sent, and retries only before that;
  `duplex` only if opening fails.
- The caller needs a token that is valid at all providers.
- **Applies to all types of calls** (kind 0–4):
  - **Methods without a stream** (kind 0): Every call is balanced anew.
  - **Streams** (kind 1–3): The provider is chosen at the `CALL`, and the whole call
    stays with it, because a running stream has state at the provider. Open streams
    count as open calls in the selection; this way new streams land at the less
    loaded providers. If a stream breaks off, it is only retried if no
    `ITEM` has flowed yet (otherwise the provider would not know where to resume) and the
    rules above permit it. Resuming at a different point is up to the application,
    e.g. with a position as an argument.
  - **`notify`** (kind 4): is sent to one chosen provider; because there is no
    response, nothing is retried.

## 14. Privacy

What is “compliant” with the GDPR or the Swiss FADP (DSG) is not a protocol but the
**operation** of a network: whoever operates it is the controller and governs purpose, legal basis
and the information given to data subjects. Alligator v2 is built so that it helps with this: data
protection by design and privacy-friendly defaults (Art. 25 GDPR, Art. 7 FADP), security of
processing (Art. 32 GDPR, Art. 8 FADP), and tools for access, erasure and notifications. This
section is a technical assessment, not legal advice.

### 14.1 Personal data in the protocol

| Data | Relation to a person | Where |
|---|---|---|
| Peer ID | pseudonymous; personal data as soon as a device is assigned to a person | handshake, tokens, logs, records |
| IP addresses | personal data | connections, address records, logs, `node.nat.observed`, `admin.peers` |
| Tokens | peer ID with groups and rights | token cache, `$token` |
| Audit log | who called which method when | every node (9.3) |
| Revocations | indirectly attributable to a holder | all nodes (8.8) |
| Address records | peer ID, IP addresses, points in time | cache, `$lookup`, pkarr |
| Relay | who is connected to whom and when | relay (13.3) |
| Load reports | utilization and equipment of a device (coarse classes, no model names) | `node.load.*` (13.5) |
| Workflow runs | caller and point in time | flow host (12) |
| Contents of calls | arbitrary, a matter for the application | always encrypted in transit |

### 14.2 Defaults

A node MUST start with these values; deviations MUST be configured explicitly:

- closed mode (8.10), metadata level 1 (5.3), profile `pq`;
- **pkarr off**: pkarr publishes into a worldwide DHT (2);
- **mDNS off** (since 0.100): neither answer nor ask until `mdns` turns it on (11.4);
  on the LAN a query reveals whom someone is looking for, an answer that the node is there;
- **relays only from a configured list** (13.3), no automatically discovered relay;
- load reports off; when switched on, only to authorized peers (13.5);
- providers' groups (13.5) only live: no log, no disk, not passed on, like load reports. A group
  name describes a role or a location, not a person, but attached to a peer ID it is a piece of
  metadata. A node answers `$token` before admission (7.1); whoever knows the `appKey` can read its
  tokens, and therefore also the zone. Separate, narrow zone tokens (8.4) reveal only the zone. A
  gateway that forwards must itself comply with a zone; a root gives it the zone token only then;
- pseudonymous logs (14.3);
- the admin API (11.1) only for tokens that name its methods; `admin.peers` shows peer IDs and IP
  addresses, not pseudonymized.

### 14.3 Retention periods and pseudonymous logs

| Stored | Period |
|---|---|
| Audit log | 30 days; IP addresses in it truncated after 7 days (IPv4 to /24, IPv6 to /48) |
| Workflow runs | 30 days |
| Token cache | until the token expires |
| Address records | until they expire (2) |
| Cache of static ML-KEM keys | 90 days after the last connection |
| Revocations | until the entry's `until` field (8.8) |
| Relay | no connection logs, only counters without peer IDs |
| Load reports | are not stored |
| Manifests | no period (no personal data) |

- **Pseudonymous logs**: peer IDs do not appear in clear text in the log, but as
  `BLAKE2s-128(key = log-key, peer-id)`: BLAKE2s with key parameter (RFC 7693),
  16 bytes of output, over the binary peer ID (`vectors/audit.json`). The `log-key` is a
  random value (32 bytes) that exists only on the node and changes every 30 days; an
  old key is deleted when its successor is older than 30 days (by then the logs of its
  period are gone). Whoever looks for a particular peer ID (access request,
  investigation) computes its hash with the existing keys.
- **IP addresses** in the log: IPv4 with dots, IPv6 as per RFC 5952 (lower case, no leading
  zeros, the longest run of at least two zero groups as `::`), IPv4 in IPv6
  (`::ffff:a.b.c.d`) as IPv4, without zone. Truncated: `a.b.c.0/24`, or the first three
  groups with `::/48` (e.g. `2001:db8:1::/48`).
- Periods count from the time of the entry: truncated when it is older than 7 days,
  deleted when it is older than 30 days. A daily file (11.4) is deleted when its whole
  day is older than 30 days.
- An implementation MUST enforce the periods itself (deleting at start and at least
  daily, even if nothing new is written; the libraries check hourly whether the last
  cleanup was 24 h ago). An operator MAY shorten them; extensions MUST be configured
  explicitly.

### 14.4 Access and erasure

The admin API (11.1) has two methods for this:

| Method | kind | Arguments | Result |
|---|---|---|---|
| `admin.privacy.export` | 0 | `[peer-id]` | `privacy-export` (Appendix C): everything the node stores about this peer ID |
| `admin.privacy.delete` | 0 | `[peer-id]` | `privacy-delete` (Appendix C): what was deleted and what remains until the end of the period |

- **Scope**: tokens with the peer ID as `holder` (ascending by token-ref), entries in the
  audit log, open connections (`peer-info`) and the static ML-KEM key, insofar as the node
  has them; since 0.84 the redemptions of invitations (`invites/`, 2: `id`, note, time,
  expiry, comparison number); in addition, as soon as they exist, address records,
  workflow runs and reservations at the relay. Every new store with personal data MUST be
  included in both methods.
- **Log**: the node searches for the entries via the pseudonym with **every** existing
  log-key (14.3), thus also in the previous period. The access result shows the entries as
  stored, with the pseudonym.
- **Erasure**: tokens (store and authorizer) and the static key are removed immediately.
  Redemptions of invitations (since 0.84) are first revoked by the node as by
  `admin.invites.revoke` and then removed from the records; the revocations are counted
  once under `retained.revocations`. All entries in the audit log (every kind serves
  security, 9.3) and the revocations remain until the end of their period (14.3); the result
  states their number, `log-bis` (most recent entry plus 30 days, in ms) and the revocations
  for blocks of the deleted tokens. Open connections stay open, but without tokens.
- **Erasure is not revocation**: whoever still has a token presents it again on the next
  connection, and the node stores it anew. Access is ended by a revocation (8.8); access
  requests and erasure concern only stored data.
- The access result is itself personal data: it is delivered only via the admin API.
- `alligator privacy export <peer-id>` or `delete` executes this on all nodes of a
  network and summarizes the results.
- Tokens SHOULD NOT contain real names, email addresses or other direct identifiers of
  persons (8.3). Names belong in the admin's directory, not in the network.

### 14.5 Records of processing, notifications, other countries

- **Records of processing activities**: `alligator privacy report` creates an overview from
  the configuration of the nodes: which data, on which nodes, for how long, to whom
  (relays, pkarr). It serves as a basis for the records under Art. 30 GDPR or
  Art. 12 FADP.
- **Personal data breaches**: handling an incident (9.4) includes checking whether personal
  data is affected. Under the GDPR, a notification to the supervisory authority is due
  within 72 h (Art. 33), under the FADP as quickly as possible (Art. 24). For this, the admin
  lists affected peers and time periods from the logs.
- **Other countries**: relays and pkarr relays may be located abroad; the pkarr DHT is
  worldwide. An operator therefore chooses relays deliberately (14.2) and documents this in
  the records of processing activities.

---

## Appendix A: Implementation plan

### A.1 Open decisions (proposals)

| Item | Proposal |
|---|---|
| Transport | **decided (0.87):** TCP and local transport, plus WebSocket (3.1; TLS only where necessary); QUIC later |
| Privacy | **decided (0.9):** defaults, retention periods, pseudonymous logs, access and erasure (section 14) |
| Relay, NAT traversal, load balancing | **decided (0.8):** Alligator v2's own building blocks (section 13) |
| Load balancing by equipment | **decided (0.10):** CPU, GPU, memory and network with `must`/`should`/`important` and measured duration (13.5) |
| XX fallback | later |
| Profile `pq` | **decided (0.4):** default profile, implemented as phase 1b directly after `classic` (section 4.1) |
| Languages | **decided (0.4):** JS, Go and Rust from the start, all three in every phase; interop matrix 3 × 3 |
| JS variant | **decided (0.9):** TypeScript without a build step during development (Node ≥ 24.12 runs `.ts` directly, tests and examples run from `src/`); the npm package ships JavaScript with `.d.ts`, because Node.js does not remove types under `node_modules` (since 0.103: `npm run build` with `tsc` to `dist/`, by itself when packing); for browsers the types are removed at publishing time, without a bundler (since 0.93: `npm run build:browser` with `stripTypeScriptTypes` from `node:module`; only the reached files of the `@noble` packages, which an import map resolves) |
| PQ authentication, hybrid roots | **decided (0.5):** now instead of in v3 (4.1, 8.11) |
| Metadata level | **decided (0.5):** level 1 as the default (5.3) |
| Administration | **decided (0.6, 0.53):** `alligator` as a command line in Rust (previously TypeScript); UI as a desktop app with Tauri and React that uses the Rust library directly; admin API (11) |
| Workflows | **open:** whether a flow system makes sense; draft in section 12 |

### A.2 Phases

1. **Noise IK + HELLO + frames + manifest** over TCP, in JS, Go and Rust, with calls of
   kind 0, `$manifest`, `$describe`, connection errors (5.1) and limits (6.5).
   Interop test: each language as client against each as server (9 combinations).
   Details: `PLANUNG.md`, section 3.
   Metadata level 1 with `PAD` (5.3) is part of this.
   Then **phase 1b, profile `pq`** (section 4.1) with PQ authentication, cache and
   retrieval of the static keys, with vectors.
2. **Streams and credits** (kind 1–3), `notify`, cancellation with 499 including
   acknowledgment (6.2).
   Then **phase 2b**: metadata level 2 (pacing, cover traffic, frames across
   message boundaries).
3. **Biscuit**: authorizer, `$token`, `$present`, token cache, groups, local access,
   revocation with `$revocations`, closed mode (8.10), limits (9.2), audit log (9.3),
   hybrid roots with PQ seal and revocations with two signatures (8.11);
   revocations with `until`, retention periods and pseudonymous logs (14.3).
   Plus the first `alligator` commands: create a root, issue, attenuate and revoke
   tokens (11.2, 11.3).
   Then **phase 3b**: admin API (11.1) including local transport in all three
   implementations, schemas in `$describe` (7.2), commands `alligator node …`;
   access and erasure (14.4), `alligator privacy …` (14.5).
   **Phase 3c (open, only if workflows are decided on)**: flow engine in JS (12),
   `admin.flows.*`, deployment via command line.
4. **Addresses**: peer ID text form, Multiaddr, address records (with `static-ek`), tickets,
   `$lookup`, mDNS with blinded ID, encrypted pkarr entries;
   connection manager (13.1) and load balancing (13.5).
   Before that the **common command `alligator`** (✅ 0.52, in Rust ✅ 0.53):
   `alligator run [node.json]` starts a node in Rust, Node.js or Go (`--engine`),
   `alligator root|token|ticket|node …` administers it;
   offline commands with the root key and commands to running nodes remain separate
   subcommands. Then **liveness at three levels** (✅ 0.70)
   (4: keepalive per transport, deadlines per call with `ERROR 504`, `$ping` only with
   open calls), and only then connection manager and load balancing (✅ 0.63–0.67).
   Then **phase 4b, NAT** (PLANUNG 67; 4b.1 ✅ 0.71, 4b.2 ✅ 0.72, 4b.3 ✅ 0.73, 4b.4 ✅ 0.74, 4b.5 ✅ 0.75, 4b.6 ✅ 0.76 with
   port mapping and test environment in Docker, 4b.6b ✅ 0.77 hole punching in TS, 4b.6d ✅ 0.78 hole punching and NAT help individually switchable, 4b.6c ✅ 0.79 IPv6 behind a router firewall, without automatic opening, 4b.7 ✅ 0.80 measurement, phase 4b accepted): port mapping, `node.nat.observed`, `node.nat.dialback`, relay,
   hole punching (13.2–13.4). Tested with Linux network namespaces and NAT
   (endpoint-independent and symmetric).
   Then **phase 4c, invitations** (PLANUNG 68; 4c.1 ✅ 0.81 format, 4c.2 ✅ 0.82 scope of the roots, 4c.3 ✅ 0.83 invitations at the inviter, 4c.4 ✅ 0.84 redemption, 4c.5 ✅ 0.85 confirmation and counter-invitation, 4c.6 ✅ 0.86 renewal, 4c.6b ✅ 0.94 own devices): invitation QR code with ticket without `static-ek` and
   one-time code, redemption over the connection (`$invite`), token from the
   invitation root only with the rights of the invitation (PLANUNG 10.7).
   Then **phase 4d, own DHT** only for one's own network (blinded keys,
   encrypted records, UDP without handshake, off by default; PLANUNG 20.3).
   Independently of this, **phase 4f, connection manager** (13.1, PLANUNG “Phase 4f”; 4f.1 ✅ `$goaway` and
   `421`, 4f.2 ✅ pool in the node, 4f.3 ✅ 0.100 finding addresses, 4f.4 ✅ 0.101 waiting time and
   limits, 4f.5 ✅ 0.102 permanent peers, 4f.6 ✅ 0.108 direct instead of relay, 4f.7 ✅ 0.109
   network change, 4f.8 acceptance in Docker, 4f.9 ✅ 0.111 inclusion in this specification).
5. **UI `alligator ui`** as a desktop app with **Tauri** (Rust) and **React**: network,
   peers and tokens, groups, nodes, calling methods, starting nodes. The app embeds
   the Rust library directly (root file, tokens, revocations, tickets, admin client,
   `run_node`); the web view only calls Tauri commands and never holds keys. It
   connects like any node over TCP (later QUIC), so it needs no WebSocket.
   The app runs on the admin's computer and administers nodes on servers via the
   admin API (11.1), like `alligator node … --peer`; on servers only `alligator run`
   runs, without a UI. Distributed as installers from the Tauri bundler (Windows MSI/NSIS,
   macOS `.app`/`.dmg`, Linux `.deb`/`.rpm`/AppImage) with app icon, entry in the Start menu
   or under Applications, optionally a desktop shortcut, an icon in the notification area
   (status, start/stop node) and signed updates.
   Graph editor (React Flow) only if workflows are decided on.
   Plus the **WebSocket transport** for pure browser apps without Tauri and networks that only
   let HTTP(S) through, also as camouflage via TLS on port 443 (specified in 0.87: 2 and
   3.1; steps WS.1–WS.9 in PLANUNG, section “WebSocket transport” (WebSocket-Transport)). Later,
   together with QUIC (phase 7), **WebTransport** (HTTP/3) as a second browser transport;
   WebSocket remains where WebTransport is missing or UDP is blocked.
6. **Measurement** of its own traffic (A.4), plus load tests across languages
   (byte budget with large items, many connections).
7. Later: XX fallback, QUIC, WebTransport for browsers.

### A.3 Libraries

Verified:

- JS `@noble/curves` 2.x: `ed25519.utils.toMontgomery(pub)` and
  `ed25519.utils.toMontgomerySecret(seed)` yield matching X25519 keys.
- JS `@noble/hashes` (`blake2s`, `hmac`) and `@noble/ciphers` (`chacha20poly1305`)
  are sufficient for an own Noise implementation.

Used (with “later” and for workflows: only planned):

| Purpose | Go | Rust | JS |
|---|---|---|---|
| Noise | `github.com/flynn/noise` **v1.1.0** (IK, BLAKE2s; no HFS; main branch marks `DH25519` as deprecated) | `snow` (split keys via `dangerously_get_raw_split()`) | own implementation with noble |
| CBOR | **own codec as per 5.4** (cross-check in the test with `github.com/fxamacker/cbor/v2`) | own codec as per 5.4 | own codec as per 5.4 |
| Ed25519 → X25519 | `filippo.io/edwards25519` **≥ v1.1.1** (`BytesMontgomery`; older versions: CVE-2026-26958) | `ed25519-dalek` 3.x (`to_montgomery`) | `@noble/curves` |
| BLAKE2s | `golang.org/x/crypto/blake2s` | `blake2` | `@noble/hashes` |
| Multiaddr | **own subset as per 2** (no library, decided 2026-12-21) | own subset as per 2 | own subset as per 2 |
| mDNS | **own implementation as per 2** (no library, decided 2026-12-21) | own implementation; `socket2` for `SO_REUSEADDR` (already in the lockfile via `tokio`) | own implementation (`node:dgram`) |
| pkarr (optional) | **own implementation as per 2** (no library, decided 2026-12-21; relay client only, no own DHT), `net/http` | own implementation with own HTTP/1.1 client (only `http://`, until TLS in phase 5); `chacha20poly1305` (already in the lockfile via `snow`) | own implementation, `fetch`; plus an in-memory relay (`servePkarrRelay`) for tests and own networks |
| Async | – | `tokio` | – |
| Biscuit | `github.com/eclipse-biscuit/biscuit-go/v2` v2.2.3 (Datalog v3.0 only) | `biscuit-auth` 7.0.0 | `@biscuit-auth/biscuit-wasm` 0.7.0 (WASM) |
| ML-KEM (pq) | `crypto/mlkem` (standard library from Go 1.24; `mlkemtest` for vectors from 1.26; `NewDecapsulationKey768(seed)` for derivation from `d ‖ z`) | `ml-kem` | `@noble/post-quantum` (`ml_kem768.keygen(seed)`) |
| ML-DSA-65 (roots) | `crypto/mldsa` (standard library) | `ml-dsa` 0.1.3 (RustCrypto, without default features, with `alloc`; `ExpandedSigningKey::from_seed(ξ)`, `sign_deterministic`, `verify_with_context`) | `@noble/post-quantum` (`ml_dsa65`; context and deterministic signing verified) |
| CEL (workflows) | `github.com/google/cel-go` | `cel-interpreter` | `cel-js` or similar (to be chosen) |
| Argon2id, XChaCha20 (root file) | `golang.org/x/crypto` | `argon2`, `chacha20poly1305` | `@noble/hashes`, `@noble/ciphers` |
| Port mapping (UPnP, NAT-PMP) | `github.com/huin/goupnp` (since 0.76), `github.com/jackpal/go-nat-pmp` (later) | `igd-next` (since 0.76) | `@achingbrain/nat-port-mapper` (since 0.76) |
| Sockets for hole punching | `net.ListenConfig`/`net.Dialer` with `Control` | `socket2` | `node:net` |
| WebSocket (3.1, since 0.87) | **own subset** over `net/http` (`Hijack`), `crypto/sha1`, `encoding/base64` | **own subset** on `tokio`; `sha1` 0.11 (RustCrypto, family of `sha2`), own Base64 | **own subset** over `node:http`/`node:net`, `node:crypto`; in the browser the built-in `WebSocket` |
| TLS for `/tls/ws` (3.1, since 0.87) | `crypto/tls`, the system's certificate store via `crypto/x509` | `rustls` 0.23 (without default features, `ring`, `std`, `tls12`) with `tokio-rustls` 0.26, `rustls-platform-verifier` 0.7, `rustls-pki-types` 1 (since 0.91, PLANUNG WS.7); `ring` comes in via `rustls`. Since 0.23.48 `rustls` marks the `ring` provider as deprecated because it has no post-quantum key exchange in TLS; the Noise handshake inside it has one in profile `pq` | `node:tls`; in the browser, the browser |
| Root file, QR code, passphrase (command `alligator`) | – | `argon2`, `chacha20poly1305`; QR code own implementation (`qr.rs`); hidden input via the system console, without an additional crate | – |
| Desktop UI (`alligator ui`, phase 5) | – | Tauri 2 (2.13, feature `tray-icon` for the icon in the notification area; `@tauri-apps/api`, `@tauri-apps/cli`; `tauri-plugin-dialog` 2.9 for selecting folders and files, called only from the Rust part); installers with NSIS 3.13 via the Tauri bundler (downloads NSIS on the first build); updates, autostart and job object own implementation without additional crates | React with function components and hooks, Vite as a build step for the UI only |
| UI controls | – | – | Fluent UI v9 (`@fluentui/react-components`, `@fluentui/react-icons`) |
| Editor (Datalog, `node.json`, arguments) | – | – | Monaco (`monaco-editor` 0.58.0), loaded only when opened, editor and JSON only; local in the installer, without network. `dompurify` pinned to 3.5.2 via `overrides` (the bundled 3.4.17 has GHSA-qm7q-q8h9-jg8q) |
| Graph editor (UI) | – | – | React Flow (`@xyflow/react`), only if workflows are decided on |

### A.4 Measurement method

- A **counting TCP proxy** (e.g. in Node) between client and server counts the
  bytes per direction. This works the same for all implementations.
- Scenarios:
  1. connection setup until “ready”, cold (manifest and tokens not in the cache) and
     warm (in the cache),
  2. 100 sequential `echo("hi")` calls → bytes per call,
  3. 100 concurrent calls → effect of batching,
  4. 60 s idle.
- A test API with about 15 methods (with `desc`, `usage` etc.), so that manifest and
  `$describe` are of realistic size.
- Only Alligator v2 itself is measured.
- How much is batched depends on the runtime (JS empties the queue after the pass of
  the event loop, Go and Rust before encrypting). Scenario 3
  is therefore stated per language. Measured in phase 1: handshake 222 bytes (level 1: 498),
  `echo("hi")` warm 26/24 bytes (level 1: 82/82), the same in all 9 combinations.
  Measured in phase 1b (profile `pq`): first contact with retrieval 9632 bytes (level 1:
  10180), afterwards 4720 bytes (level 1: 4994), first contact with a known `ek-r`
  5906 bytes; `echo("hi")` as with `classic`.
  Measured in phase 2: 100 items `"hi"` in one source stream cost server → client
  **6 Noise messages, 709 bytes** (difference to 0 items, server TS and Rust; server Go
  6–11 messages depending on timing, up to 799 bytes). This is the basis for phase 6;
  the interop test allows at most 20 messages.
  Measured in phase 3 (spike): a token as per 8.3 (peer ID of 34 bytes, one right, one
  prefix, one group, expiry) has 319–321 bytes, with one attenuation 481–485 bytes
  (depending on the library). Of this, only the 16-byte reference goes into the handshake (8.7).
  Measured in step 3.1 (`alligator`, TS): text form (11.2) in profile `classic`
  521 characters, in profile `pq` 8,948 characters (without root key 5,820); revocation
  (8.8) 183 bytes and 3,540 bytes respectively.

### A.5 Still to be verified

Settled according to specification and sources (2026-12-20), still to be tried out in the spike
of phase 3:
- Byte literals `hex:…` written in lower case; by default, policies trust only the
  authority block and authorizer; `or` in checks exists in v3.0, `!=` only from v3.1.
- `biscuit-go` can only do Datalog v3.0, `biscuit-wasm` 0.7.0 up to v3.3.

Verified in code (phase 1, 2026-12-20):
- Noise: the own JS implementation passes the cacophony vector and produces the same
  bytes as `flynn/noise` and `snow` (`vectors/noise-ik.json`).
- `flynn/noise` v1.1.0 exposes the split keys (`CipherState.UnsafeKey`) and the
  handshake hash (`ChannelBinding`) and aborts on an all-zero DH result. Fixed ephemeral
  keys via `Config.Random`.
- `snow` 0.10.3 exposes handshake hash and split keys (feature
  `risky-raw-split`) and allows fixed ephemeral keys. **It does not reject an all-zero
  DH result**; the Rust implementation therefore uses, via its own
  resolver, an X25519 with this check.
- ML-KEM encapsulation with fixed randomness (phase 1b): Go `crypto/mlkem/mlkemtest.Encapsulate768`,
  Rust `ml-kem` 0.3 `EncapsulationKey::encapsulate_deterministic` (without feature `hazmat`
  only documented as hidden), JS `ml_kem768.encapsulate(ek, m)`. With system randomness this is
  exactly Encaps as per FIPS 203 (random `m`, then Encaps_internal). All three check `ek`
  in doing so as per FIPS 203 (length and modulus).
- `snow` sets new transport keys with `rekey_manually`; the nonces stay where they
  are, so 0 after the handshake, as 4.1 requires.

Verified in code (phase 2, 2026-12-20):
- The state machine from Appendix E runs as a pure function in all three languages and carries
  every call, including kind 0; credits and backpressure are tested in Go, TS and Rust
  (the sender stops after 16 items, `CREDIT 8` after the 8th item consumed).
- `go test -race` needs cgo and therefore does not run on Windows without a C compiler.
  Until there is a CI on Linux, repeated test runs substitute for the race detector.
- Fuzzing (2.7): Go fuzzes coverage-guided with `go test -fuzz`; TS and Rust use
  a small own mutator with a fixed seed, without additional packages.
  `cargo-fuzz` needs Rust nightly and libFuzzer and runs on Windows only
  experimentally. No bug in 7 targets (CBOR, frames, HELLO, manifest, peer ID,
  state machine, since 0.88 Multiaddr only in Go). All three languages decide the 1010
  inputs from the Go corpus identically (`vectors/fuzz-corpus.json`; if the local corpus is
  missing for a target, `go run ./cmd/fuzzcorpus` keeps its previous entries).
- For a later CI on Linux: race detector (Go), `cargo-fuzz` for Rust, nightly
  10 min per fuzz target and language, then regenerate `vectors/fuzz-corpus.json`
  (`go run ./cmd/fuzzcorpus`).
- Rust uses `ed25519-dalek` 3 and `curve25519-dalek` 5 (`to_montgomery`,
  `is_small_order`). All three languages reject non-canonical keys by re-encoding
  and comparing, because the libraries accept them when decoding.
- ML-KEM: deterministic keys from `d ‖ z` are identical in all three languages
  (Go `NewDecapsulationKey768`, Rust `ml-kem` 0.3 `from_seed`, JS `ml_kem768.keygen`).
- Interop phase 2 (2.8): `node interop/run.ts` checks in all 18 combinations source
  and sink with 10,000 items, duplex, `notify`, cancellation and 100 cancelled streams
  (no handler is left hanging), the slow reader (the sender stops exactly at the
  credit window, nothing is buffered) and 65 concurrent calls; against every
  server with raw frames the credit violation (`ERROR 400`), exactly one `ERROR 499`
  after the cancellation, the same ID afterwards without mixed-up frames, and the limits for
  connections from 9.2 (10 handshakes/s and 16 connections per IP). Runtime about
  2 min.
- `ERROR 429` can only be triggered with a test switch: with the default values,
  the caller waits locally from its own 65th call on (6.5). The test peers set
  their own limit to 128 for this.
- The byte budget (6.5, 9.2) is checked only by each language's own tests; a
  load test across languages with large items belongs to phase 6.

Verified in code (phase 3, spike 3.0, 2026-12-20):
- Tokens from Go, Rust and JS are decided identically in all three languages as soon as
  blocks with a version other than 3 are rejected (8.2). The revocation IDs
  match.
- `biscuit-wasm` loads in Node 24 without a flag. With the normal import there is an
  ExperimentalWarning; whoever instantiates the WASM themselves (`biscuit_bg.js` and
  `snippets/…/inline0.js` as imports) gets none. At startup the
  library writes “biscuit-wasm loading” to the console.
- Block version: Rust reports it (`block_version`), JS does not, Go reads only version 3.
  Therefore all three check it themselves in the protobuf (8.2).
- Default limits: Go 1000 facts, 100 iterations, 2 ms; Rust and JS 1000 facts,
  100 iterations, 1 ms and additionally 1000 “steps”, which Go does not have. All
  facts are counted, but checked only when new ones arise; 1200 local facts therefore
  pass as long as the token has no rule (more precisely in step 3.3, 9.2). Rust and JS have
  limits on reading (`DeserializationLimits`), Go does not.
- Runtime of one check including parsing the policies: Rust about 110 µs, JS about
  140 µs, Go about 690 µs (Go's parser is slow).

Verified in code (phase 3, step 3.1, 2026-12-20):
- The same pre-check (8.2) in all three languages with shared vectors
  (`vectors/token-precheck.json`). Tokens and one revocation (profile `classic`) from
  `alligator-admin` are read and decided identically in Go and Rust
  (`vectors/tokens.json`, all policies from 8.5).
- All three libraries expose the signature of the authority block (`revocation-id-0`, 8.11)
  as the first revocation ID. ML-DSA-65 in JS (`@noble/post-quantum`):
  signing with context and deterministically for vectors works.
- `biscuit-wasm` 0.7.0: `addCodeWithParameters` aborts with a WASM panic on bytes and date
  (8.3). Without explicit limits, the first check in the test occasionally fails
  on the time limit (9.2).

Verified in code (phase 3, step 3.2, 2026-12-20):
- `node.json` and `access.datalog` (11.4, 8.4): TS, Go and Rust decide all 38 cases
  from `vectors/config.json` identically, including the errors. Peers in all three languages start
  from the same file with the same peer ID and check it with `--check`.
- `\p{L}` (JS, Go) and `char::is_alphabetic` (Rust) are not the same; therefore ASCII for
  names (8.3).

Verified in code (phase 3, step 3.3, 2026-12-20):
- Authorizer (8.3–8.5, 8.7) in all three languages with shared vectors
  (`vectors/authorizer.json`: 8 sequences with 76 steps, facts for 6 calls): matrix
  of the policies, attenuation from 8.6 with `arg`, token of another peer or root,
  expiry, revocation, multiple tokens and their maximum number, pre-check, expensive tokens,
  large `access.datalog`, time limit, cache. All three decide identically.
- biscuit-auth (Rust 7, `biscuit-wasm` 0.7) writes `[…]` as an array into blocks of
  version 3; `==`, `!=`, `!==` and `||` result in version 4 or 6 (8.2).
- `biscuit-go` checks the facts limit only after a whole iteration: a token with
  64,000 possible facts runs into the time limit there, in Rust and JS into the
  facts limit (8.5). A first call in JS broke a time limit of 50 ms under load
  (parallel tests).
- ML-DSA-65 in Go from the standard library (`crypto/mldsa`, tested with Go 1.27.5):
  seal (8.11) and own root ID from the seed (8.1) are byte-identical with JS
  (`@noble/post-quantum`).
- Cost of a new decision (2 tokens, 2 local facts): JS 0.15–0.2 ms, Go
  0.13 ms; from the cache JS 3 µs, Go 0.24 µs.

Verified in code (phase 3, step 3.4, 2026-12-20):
- Transmission (7.1, 8.7, 8.10) in all three languages: tokens from the HELLO from the
  store or with `$token`, `$present`, holder on presentation, store `tokens/`
  (11.4), closed mode with deadline, 403 per application method. Interop in profile
  `classic`: token from the admin (JS), each language as client and as server (9/9): without
  a token closed, with a token in the HELLO allowed or 403, supplied later with `$present`.
- Without the holder check, a peer with others' tokens would have occupied slots and counted
  as admitted (8.7, 8.10).
- In JS a simple probe token was not enough: the first real check still needed
  13 ms and was rejected because of the time limit (9.2).
- From the second connection on, the token comes from the store; admission then needs
  no call of `$token`.

Verified in code (phase 3, step 3.5, 2026-12-20):
- Revocation (7.1, 8.8, 11.4) in all three languages: strict check against
  `vectors/revocation.json` (Rust only `classic`), store `revocations/`, responses
  to `$revocations` and query per root. Interop in profile `classic`: entry at the
  client, the server queries every 300 ms, afterwards `ERROR 403`, each language as
  client and as server (9/9).
- A classic entry has 183 bytes (payload 109; with `until = 0` 179), a pq entry
  3540 bytes (payload 143). A query with nothing new costs one CALL and one DONE.
- Found: in Rust the admission deadline also disconnected an already admitted
  peer if its only token was revoked before the deadline expired (connection closed
  instead of 403); in Go the timer could still fire just after being stopped. Now the
  deadline applies only until admission (8.10).
- Interop: the server remembers revocations across connections; each combination
  therefore needs its own token.

Verified in code (phase 3, step 3.6, 2026-12-20):
- Audit log (9.3, 11.4, 14.3) in all three languages with the same bytes against
  `vectors/audit.json`: pseudonyms, 23 addresses (notation and truncation, also
  leading zeros, `::1.2.3.4`, zones), 5 entries and a sequence of 16 steps
  (rate limit with `dropped`, truncation after 7 and deletion after 30 days). Go (`netip`) and
  Rust (`std::net`) parse like the own parser in TS.
- Entries from real connections: 403, forbidden NOTIFY, token of a foreign root,
  admission deadline, handshake rate, length 0 and broken frame. Interop: every
  server writes its log to disk, TS reads the files of TS, Go and Rust
  (3/3).
- Found in interop: “Phase 2” failed once in profile `pq` (Go → Go) because the
  checks before it needed more than 10 handshakes per second and IP; the server rightly
  refused as per 9.2. The run now waits for one window. An entry `rejected rate`
  would have shown the reason immediately.

Acceptance of phase 3 (PLANUNG 5.3, 2026-12-20, profile `classic`, `interop/run.ts`):
- Example from 8.9 in all 9 combinations: token with `group("admins")`, `right("echo")`
  and expiry, at the node `group_prefix("admins", "contacts.")` and
  `group_right("admins", "lb.addrs")`; `contacts.put`, `lb.addrs` and `echo` allowed,
  `callback` 403.
- Token with `!=` (block version 6): every server rejects it with `precheck:version`
  (8.2), gives no manifest and closes after the deadline; the same entry in the audit log of
  all three languages. The admin cannot create such a token.
- Security tests (PLANUNG 8.6) via the shared vectors in all three languages:
  matrix of the policies (`authorizer.json`, `tokens.json`), token of another peer,
  expired, attenuated, revoked (`revocation.json`), garbage bytes, too large, too
  many blocks (`token-precheck.json`), expensive rules and time limit (S4), closed
  mode (S2).
- Without rights with the default deadline: no manifest, closed after 9997–10,022 ms
  (measured at the peer from the end of the handshake, plus the runtime).
- Warm connection with one token: handshake 240 instead of 222 bytes (+18, as calculated
  in 4; the criterion has no reserve), 4 messages each as without a token, no
  `$token`.

Verified in code (phase 3b, step 3b.0, 2026-12-20):
- Nodes from `node.json` (11.4) in all three languages (`nodeFromConfig`): roots and
  own root, mode, `access.datalog`, all limits including `admissionS`, stores
  `tokens/`, `revocations/`, `audit/`; stored revocations apply after the restart
  before the first call. Interop: every server only with `--config`, example 8.9 in 9/9
  combinations, disconnected after 1 s without a token (`admissionS: 1`), afterwards a token in
  `tokens/` and a valid `audit/`.
- `idleTimeoutS = 0` means “never”; the libraries express this differently (TS 0,
  Go negative, Rust `None`), `nodeFromConfig` translates it.
- Fixed and not in `node.json`: size of the token store (10,000), rate of the
  audit log (100/s), query interval of the revocations (15 min).

Verified in code (phase 3b, step 3b.1, 2026-12-21):
- `admin.status`, `admin.peers` and `admin.log` in all three languages, with `live`.
  `admin.log` reads the daily files; reading and subscribing for `live` without a gap.
  Interop: every server with `--config` offers the methods; with a token
  `right_prefix("admin.")` all 9 combinations answer identically (status, the caller's
  connection, 6 entries in the log).

Verified in code (phase 3b, step 3b.2, 2026-12-21):
- Writing admin API (11.1) in all three languages, IDs 43–54; changes take effect
  immediately and are still in `node.json`, `access.datalog` and `held/` after the restart.
  Takeover protection in the authorizer (`adminRemote`, only `right($m)`). Interop with
  `adminRemote: true`: with `right_prefix("admin.")`, `admin.roots.ls` and
  `admin.config.set` are 403, with a token that names them with `right("…")` allowed; all
  9 combinations and the restart give the same lines.
- Go and Rust write the keys of `node.json` alphabetically, TS keeps the
  order (11.4 allows both).
- Under load (full test suite, interop in parallel) the Datalog evaluation exceeded
  the 5 ms of wall-clock time on a few occasions and gave a false 403; the tests set
  `datalogTimeMs` to 1000.

Verified in code (phase 3b, step 3b.3, 2026-12-21):
- Local transport (11.1) in all three languages with the same handshake: Windows named
  pipe (Go via `golang.org/x/sys/windows`, Rust via `tokio::net::windows::named_pipe`
  without an additional package, TS via `node:net`), otherwise Unix socket. A fresh node without
  roots: over the network, `admin.roots.add` and `admin.config.set` are 403 even with a token
  of its own root, locally allowed without a token; the new root applies immediately over the
  network. A client that expects a different node fails in the handshake; a
  second node on the same address does not start. Interop: all 9 combinations
  add a root locally and remove it, with the same line.
- The pipe in Go is self-built (overlapped input/output); a deadline newly set during an
  operation takes effect only on the next one. This suffices because deadlines are only set in
  the handshake.
- In Rust the connection now carries an arbitrary byte stream; no measurable
  difference.

Verified in code (phase 3b, step 3b.4, 2026-12-21):
- Validation against schemas (7.2) in all three languages with the same 60 vectors; the
  node checks `args` after authorization and sends `ERROR 400` with path. Over the network
  without the right 403 even with wrong arguments, locally 400. Descriptions of the 15
  admin methods: 1940 bytes, the same bytes in all languages; in interop the hash
  of `$describe` is identical in all 9 combinations.

Verified in code (phase 3b, step 3b.5, 2026-12-21):
- `alligator-admin node …` (TS) against fresh nodes in JS, Go and Rust: root, identity
  of the admin, token `right_prefix("admin.")` and nodes with the command line only; locally
  without a token roots, groups, configuration (with a schema violation), tokens and
  revocations; over the network reading allowed, `admin.roots.add` 403 (takeover protection).
  The outputs are identical in all three languages.
- More than 10 local commands per second made the handshake fail silently, because the
  local connections together counted like one address; hence 9.2 and 11.1 in 0.35.

Verified in code (phase 3b, step 3b.6, 2026-12-21):
- `admin.privacy.export` and `.delete` (14.4) in all three languages: peer with two
  tokens and one forbidden call, access request, one token revoked, erasure (2
  tokens, 1 revocation remains), afterwards 403 on the same connection; erasure repeatable.
  Revocation IDs taken directly from the protobuf, equal to those of the Biscuit libraries.
- `alligator-admin node privacy export|delete` against nodes in JS, Go and Rust with
  identical lines; after the erasure the admin presents its token again (not a
  revocation).

Verified in code (acceptance of phase 3b, 2026-12-21, profile `classic`,
`admin/src/abnahme.test.ts`):
- Fresh root and three fresh nodes (JS, Go, Rust) with `alligator-admin` only: issue a
  token, `echo` allowed, revocation to every node, afterwards `403`.
- Takeover protection: over the network with `right_prefix("admin.")`, `admin.roots.*` and
  `admin.config.set` are `403`, reading works.
- 19 calls of all 17 `admin.*` methods over the local transport with the same
  CBOR bytes in all three languages (without the fields from 11.1 “Identical responses”),
  including codes, messages and `$describe`; every method with invalid arguments
  `400 args[0]: …`. Found: `admin.roots.remove` with an invalid root ID gave 404 in JS
  instead of 400 (fixed, 11.1).
- Full interop in both profiles afterwards still green, unchanged (18/18).

Verified in code (phase 4b, step 4b.6, 0.76, 2026-12-21), in a Docker test environment
with real NAT (`node interop/docker-nat.ts`: one container with network namespaces,
public network with relay R in Go and helpers H1 in Rust and H2 in TS, two private
networks behind `iptables` MASQUERADE, `miniupnpd` in NAT2), plus one more test each in TS,
Go and Rust for 8.10 and one more check each in Go and Rust for `node.nat.sync`:
- Endpoint-independent NAT: A Go → B Rust and A Rust → B Go connect via R and
  then directly (hole punching in 8 to 14 ms after the relay); `echo` goes directly.
- Symmetric NAT (`--random-fully`): A Go → B Rust stays on the relay after 3 attempts,
  `echo` continues to go over it.
- A TS → B Go and A Go → B TS: via the relay; TS does not punch (`404`).
- Port mapping: B in Rust, Go and TS with `"portMapping": true` behind NAT2 gets the
  forwarding from `miniupnpd`, A dials B directly via the public address, on
  shutdown the forwarding is gone again.
- Found and fixed: B discarded `node.nat.sync` (authorizer on `NOTIFY`, 13.4); B behind
  NAT did not know its public IP (13.4, D5); Go listened on `0.0.0.0` over both
  protocols and lost the IPv4 candidates (13.4); a node in closed mode
  disconnected its own connection to the relay after 10 s (8.10); `alligator run` did not
  delete the forwarding on Ctrl+C (13.2).

Verified in code (phase 4b, step 4b.6b, 0.77, 2026-12-21), 3 more tests in TS and in the
Docker environment from 4b.6 (11 scenarios green):
- Endpoint-independent NAT: A TS → B Go, A Go → B TS, A TS → B Rust and A TS → B TS
  connect via R and then directly (hole punching in 39 to 93 ms after the relay,
  with probe); `echo` goes directly. Go ↔ Rust unchanged, direct.
- Symmetric NAT: A TS → B Go stays on the relay after 3 attempts (15 s), `echo` continues
  to go over it.
- Loopback (Windows and Linux): A and B in TS via a relay in TS, then directly via the
  listening addresses; A is the Noise initiator, the relay connection closes gracefully.
  `node.nat.punch` over TCP gives `403`; rules for candidates and targets.
- Checked beforehand: simultaneous open with Node 24 works on Linux if foreign SYNs are
  silently dropped; on loopback and on Windows it does not (immediate RST or
  `ECONNREFUSED`). On Linux several connections at the same time work from the same port, on
  Windows only one (`EADDRINUSE`); after closing, the port is immediately usable again
  in both.
- Found and fixed: a late connection from B to A's listening port hung after the
  win until the handshake deadline; A now closes such connections until the deadline
  (13.4).

Verified in code (phase 4b, step 4b.6d, 0.78, 2026-12-21), one more test each in TS, Go and
Rust and 68 config vectors (4 new):
- `"nat": {"dialback": false, "punch": false}`: `node.nat.observed` works, `node.nat.dialback`
  and `node.nat.punch` give `404`; hole punching itself is not ready (TS).
- `"nat": false` now also removes `node.nat.punch`.
- Vectors: individual entries, unknown entry (`nat.<name>` `unknown`), wrong type
  (`nat.<name>` `type`), list instead of object (`nat` `type`); the checked configuration
  always shows `nat` as an object.
- Found (open, 4b.7): in Go the relay connection closes after successful hole
  punching only after the deadline of 5 s (graceful close as per 6.6), in TS immediately.
- Fixed (2026-12-22): Go now closes the relayed connection after successful hole
  punching immediately, like TS and Rust, as soon as nothing is open any more. The delay up
  to the cap of 5 s came from the relay node (Go): during cleanup its handlers waited
  on a read that ended only on the hard close. The finding from 4b.6d is thereby
  settled.

Verified in code (phase 4b, step 4b.6c, 0.79, 2026-12-21), one more test each in TS, Go and
Rust (helper per candidate) and extended tests for candidates; Docker environment from
4b.6 with IPv6 (PLANUNG J8), 21 scenarios green:
- IPv4 behind symmetric NAT, IPv6 behind a firewall without NAT (inbound only
  `ESTABLISHED,RELATED`): A Go → B Rust, A Rust → B Go, A TS → B Go, A Go → B TS and
  A Rust → B TS connect via R (IPv4) and then directly over IPv6
  (`[2001:db8:2::10]:…`), hole punching in 9 to 242 ms; `echo` goes directly. If B's first
  SYN reaches A's firewall before A's, it drops it, and TCP
  retransmits it after 1 s: then about 1 s.
- Firewall drops everything incoming over IPv6: A Go → B Rust stays on the relay after 3
  attempts (15 s), `echo` continues to go over it.
- Reachability: B with H1 and H2 over IPv6 and R over IPv4 reports `private` in Go, Rust and
  TS (the IPv4 candidate is seen only by R and remains unchecked, J5); with port 4100 opened
  by hand, B (Rust) reports `public`, and A dials B directly over IPv6 without a relay.
- The 11 scenarios from 4b.6 and 4b.6b remain green; R, H1 and H2 now listen on
  both families with the same port.
- Found and fixed: listening on `::` was dual-stack in all three languages (Go also
  on `0.0.0.0` without hole punching), a second entry with the same port failed
  (J1); Rust knew no own IPv6 address for `::` (J2); reachability asked helpers about
  IPv6 candidates over IPv4 (`403`) and stayed `unknown` (J5); candidates with
  ports of the other family (J6). In the test environment every `nattest init` put a
  further token into `held/`; after 9 runs in the debug container it no longer fit into
  the 8 slots of the HELLO and every handshake failed; `init` now empties `held/`.
- Found (open, protocol): a dialer that sends nothing for 10 s after the handshake is
  disconnected by an acceptor in closed mode, even if its HELLO
  names valid tokens: the acceptor may fetch `$token` only after the dialer's first
  transport message (B7) and disconnects after the deadline (8.10). In the
  test environment this hit B (Go) at H2 (TS) on first contact, about every other run,
  depending on whether the relay reservation happened to trigger a message beforehand. The
  drivers now call `$manifest` after `connect`, like an application that uses the
  connection. Proposal: the dialer sends an empty message (PAD) directly after the handshake
  if its HELLO names token refs.

Verified in code (phase 4b, step 4b.7, 0.80, 2026-12-22), acceptance of phase 4b: measurement in
the Docker environment from 4b.6 (PLANUNG AM1–AM6), all 21 scenarios green, measured after the
Go fix for closing the relay connection (R is Go). Counted at A, the dialer, in
A's namespace: bytes on the wire with IP and TCP headers, both directions together.
A and B already hold their reservation at R; profile `classic`; one run per scenario.
“To relay”: dialing via the relay and one `echo`; “to direct”: hole punching and one
`echo`, direct or (if it fails) via the relay.

| Scenario | to relay ms | via R | to direct ms | via R | to B | rest | direct |
|---|---|---|---|---|---|---|---|
| eim: A Go → B Rust | 33 | 4324 | 17 | 1688 | 2342 | 148 | yes |
| eim: A Rust → B Go | 145 | 4084 | 12 | 1554 | 2156 | 148 | yes |
| sym: A Go → B Rust | 17 | 3762 | 15013 | 3598 | 900 | 500 | no |
| eim: A TS → B Go | 30 | 3624 | 40 | 3164 | 2156 | 148 | yes |
| eim: A Go → B TS | 68 | 3592 | 55 | 1554 | 1970 | 296 | yes |
| eim: A TS → B Rust | 51 | 3946 | 51 | 3216 | 1970 | 148 | yes |
| eim: A TS → B TS | 65 | 3486 | 93 | 3164 | 1970 | 296 | yes |
| sym: A TS → B Go | 32 | 3454 | 15090 | 9234 | 900 | 1252 | no |
| ip6 fw: A Go → B Rust | 66 | 4566 | 36 | 1606 | 2536 | 292 | yes |
| ip6 fw: A Rust → B Go | 28 | 3876 | 10 | 1554 | 2536 | 292 | yes |
| ip6 fw: A TS → B Go | 38 | 3820 | 234 | 3232 | 2534 | 292 | yes |
| ip6 fw: A Go → B TS | 29 | 3592 | 69 | 1570 | 2616 | 440 | yes |
| ip6 fw: A Rust → B TS | 62 | 4028 | 57 | 1570 | 2616 | 440 | yes |
| ip6 drops everything: A Go → B Rust | 34 | 3928 | 15017 | 3464 | 2100 | 916 | no |

- Up to the connection via the relay: 17 to 145 ms and 3.5 to 4.6 kB, all via R
  (`node.relay.connect`, Noise handshake with B through the relay, one `echo`).
- Up to the direct connection: hole punching in 10 to 93 ms, once 234 ms (A in TS over
  IPv6). Via R 1.6 to 1.7 kB (`node.nat.punch`, `node.nat.sync`, closing the
  relay connection), with A in TS 3.2 kB, because TS first asks R over a probe connection for
  the address of its port X (X1). Directly to B 2.0 to 2.6 kB (handshake, `echo`,
  closing). Rest 148 to 440 B to other addresses, presumably attempts at further
  candidates of B that are not reachable (not checked individually).
- Together from dialing to the direct connection: 38 to 272 ms and 7.4 to 9.9 kB.
- If hole punching fails (symmetric NAT, IPv6 firewall drops everything): after 3
  attempts 15.0 to 15.1 s; via R 3.5 to 3.6 kB, with A in TS 9.2 kB (a new probe of X per
  attempt); 0.9 to 2.1 kB of SYNs to B that do not arrive; rest 0.5 to 1.3 kB.
- The values vary between runs by a few tens of ms: a trial run before the Go fix
  gave 23 to 74 ms up to the relay and bytes within about 10 % of this table.

Verified in code (phase 4c, step 4c.6b, 0.94, 2026-12-22), in TS, Go and Rust each with
own tests (`invite-devices.test.ts`, `invite_devices_test.go`,
`rust/tests/invite_devices.rs`) and crosswise, per profile with three nodes H, L and B:
- H invites L with `device`: both have the other's root with scope `visitors` in
  `roots` and the other device in `invites/devices`; `admin.invites.devices` shows it.
- H invites B (`mutual`, 1 h): `anywhere` is set without being specified, B gets `devices`
  with L and writes it into `.from`; B calls L with H's token as well.
- C redeems at H and L; the revocation on L takes effect immediately on H too. Reports from
  peers that are not own devices: `403` `not an own device`.
- H stopped: B renews at L and gets a token from L's root with `devices` = H, which is
  valid at L; L has its own record for this.
- A revocation on L while H is stopped waits (`waiting` 1) and goes out at the next
  contact.
- “H lost” on L: `revoked` 1, `waiting` 0 (B notified immediately), `roots` empty,
  H marked as lost; B revokes its counter-token for H and enters H in `.from` as
  `lost`. A second time `400` `device already lost`, a non-device `404`
  `unknown device`. H with its own identity and own tokens can no longer report L as
  lost and can no longer report anything to B.
- Interop (`interop/devices.ts`): three real nodes in the rotations (H, L, B) = (ts, go,
  rust), (go, rust, ts), (rust, ts, go) in both profiles, 48 checks.
- Finding (PLANUNG IG5): L does not know H's `valid-s` and calculates with 90 days. Finding
  (IG9): in closed mode, one contact would not admit the other device without a token;
  own devices and inviting nodes are therefore admitted (without rights). Finding (IG13):
  L knows only its own contacts.

Verified in code (phase 4c, step 4c.6, 0.86, 2026-12-22), in TS, Go and Rust each with
own tests (`invite-renew.test.ts`, `invite_renew_test.go`, `rust/tests/invite_renew.rs`)
and crosswise:
- In both profiles with `valid-s` 1 h: when fresh, `node.invite.renew` gives `403` `not due`,
  also with `token-ref`; a wrong argument `400` `[? token-ref]`; B does not renew yet.
- With A's redemption in the last third (15 of 60 minutes left) and B's clock 45 minutes
  ahead, B renews on its own over the open connection: the old token together with `.root`
  and `.from` is gone from `held/`, the new one has the group `visitors` and a lifetime of a good
  hour, the record at A has two tokens. Right afterwards no second attempt.
  Over a new connection with the new token, echo works.
- A foreign token (other root, admitted at A): `403` `no redemption`.
- `admin.invites.revoke` gives 2 entries (old and new token), afterwards `403` `no
  redemption`.
- Interop (`interop/invite.ts`), all 9 pairs in both profiles, 180 checks: in addition
  too early `403` `not due`; with A's record in the last third a new token of the same
  root ID, two tokens in the record, echo with the new token.
- Finding (PLANUNG IR2): B can hold several tokens from A; hence `[? token-ref]`.
  Finding (IR7): `Code()` of biscuit-go omits the first block; Go reads the deadline from
  `String()`. Finding (IR9): in profile `pq`, every new client without the static
  key needs up to three handshakes (4.1); the interop test thus exceeded 10 handshakes per
  second (9.2) and sets `handshakeRate` 100 at A.

Verified in code (phase 4c, step 4c.5, 0.85, 2026-12-22), in TS, Go and Rust each with
own tests (`invite-confirm.test.ts`, `invite_confirm_test.go`,
`rust/tests/invite_redeem.rs`) and crosswise:
- Library hook: it sees B with the same comparison number that B has in the result
  (and that `inviteSas(code, A, B)` gives); after the yes, B immediately calls the group. B
  again: no second question. No gives B `403` `invite`, the use remains.
- Admin API with a short waiting time (0.4 s and 1.5 s): without an answer `403` and audit
  exactly `declined <id>`; `admin.invites.pending` shows the waiting redemption with peer and
  number, `.confirm` with a foreign peer ID gives `404` `no waiting redemption`, with a broken ID
  `400`, with the correct one lets it through; afterwards `pending` is empty.
- Counter-invitation in both profiles: B has a record with bit `mutual` and one
  redemption for A, A has the token in `held/` with `.root` and uses it to call echo at B
  over its own connection (another method `403`); accepting again uses the same
  record; without the bit `back: false`; `back-groups` outside `invite.groups` `400`
  `back-groups[0]: scope`; if the redemption fails (invitation used up), the new
  counter-token is revoked and its record gone.
- `back` at A: wrong holder `400` `back rejected: holder`, wrong root ID
  `back rejected: root`, wrong form `back must be [root-id, token-result]`, all without
  a use; correct `ok` and in `held/`.
- `vectors/schema.json`: `admin.invites.pending`, `.confirm` and `.accept` with `sas` and
  `back` (now 25 descriptions).
- Interop (`interop/invite.ts`), all 9 pairs in both profiles, 162 checks: in addition
  `back-groups` without the bit ignored, `confirm` with `mutual` via `pending` and `confirm`
  with the same number at A and B, A calls `node.load.get` at B with the counter-token
  (`admin.status` `403`), declining gives B `403` `invite`, `back` with wrong holder `400`.
- Finding (PLANUNG IC1): a token does not carry its root key; `back` needs the
  root ID. Finding (IC8): every acceptance leaves a connection open; accepting several times
  can occupy the 4 connections per peer (9.2). Finding (IC9): a root with a scope never
  grants `admin.*` (8.5), not even with the counter-token.

Verified in code (Phase 4c, step 4c.4, 0.84, 2026-12-22), in TS, Go and Rust, each with its own
tests (`invite-redeem.test.ts`, `invite_redeem_test.go`,
`rust/tests/invite_redeem.rs`) and across languages:
- In both profiles: B accepts and, over the connection of the redemption, immediately calls the
  group's method (admitted without `$present`); another method returns `403`; `held/`
  has the token and `.root` with the root ID; the record has no use left and one
  redemption. B again: the same token, no second redemption. In profile `pq` the
  first contact succeeds without `static-ek` in the invitation.
- C with the used-up, a random, an expired and a deleted
  code: each time `403` `invite`. After these 5 failed attempts even a valid code
  from the same IP returns `429`. Wrong arguments (15 bytes, none, 40 bytes) return `400`.
- Four simultaneous redemptions of an invitation with `uses: 1`: exactly one succeeds, three
  get `403`.
- Suspended deadline: with `admissionS` = 1 and a redemption that takes 1.5 s, the
  connection stays open and is admitted afterwards. The HELLO payloads of both sides do not
  contain the code. The audit log has exactly `invite` with `ok <id>`.
- `admin.privacy.export` shows the redemption; `admin.invites.revoke` returns 1 entry, the
  open connection then gets `403`, the completed record is deleted, a second
  revocation returns `404`. `admin.privacy.delete` of another peer removes its
  redemption and reports `deleted.invites` = 1 and `retained.revocations` = 1.
- Without `invite` and over the local transport, `$invite` returns `404`.
- `admin.tokens.put` with a root ID in profile `pq`: without root ID `token rejected: root`,
  foreign holder `token rejected: holder`, broken root ID `not a valid root ID`;
  valid with `.root`, which `.remove` deletes as well.
- `vectors/manifest.json`: 6 valid (IDs 2^20 − 1 and 2^21 instead of the previous 2^20), 21
  invalid (new: 2^20 and 2^21 − 1), `invalid_encode` with the IDs 7 and 2^20; all three
  reject them alike. `vectors/schema.json`: `admin.tokens.put` with `root-id`,
  `admin.invites.revoke` and `.accept` (now 23 descriptions).
- Interop (`interop/invite.ts`): A as a peer in each language, B as a running node in
  each language (TS, Go, `alligator run`), all 9 pairs in both profiles, 90 checks:
  B accepts via `admin.invites.accept`; with B's seed and the token from `held/`, echo is
  allowed and another method gets `403`, accepting again returns the same reference,
  another peer with the code gets `403` `invite`.
- Finding: Rust let the admission deadline keep running after the redemption, before it
  admitted B; with an almost expired deadline the node could have closed in between.
  Now, as in TS and Go, admit first, then let it keep running (8.10).
- Finding (PLANUNG IE13): the previously valid manifest case "large IDs" used 2^20.

Verified in code (Phase 4c, step 4c.3, 0.83, 2026-12-22), in TS, Go and Rust against
the same vectors:
- `vectors/invite.json` has `records` (2 records, one with all fields and two
  redemptions) and `invalid_records` (13: wrong length, `code-hash` with 31 bytes, no
  or 5 groups, invalid group names, negative number, wrong types, redemption with 4
  elements or an invalid peer ID, token with 3 elements, not deterministic).
- `vectors/config.json` has 7 more cases (now 81): `invite` with and without `confirm`,
  `null`, all errors in one object, without `groups`, 17 groups, not an object.
- `vectors/schema.json`: descriptions of `admin.invites.ls`, `.create`, `.remove` and
  `.root` (now 21); `vectors/audit.json`: an entry `invite`.
- Token of the invitation root in both profiles: precheck, holder, groups, expiry and
  `node` check in the text of the authority block, without `node` with `anywhere`, seal in
  profile `pq`; invalid holder, no group, invalid name and too long a deadline are
  rejected. Revocation entry of the invitation root valid per 8.8 (in profile `pq` with
  both signatures).
- Admin API in all three languages over the network: `admin.invites.root`, `root.seed` with
  64 hex characters, invitation root not in `admin.roots.ls`; ten invalid inputs to
  `.create` return `400`; the invitation has peer ID, flags, one address and a matching
  `id`, the record contains the `code-hash` but not the code; `device` sets
  `mutual` and `net`; `.ls` without code; after the restart the same invitations and
  the same root; `.remove` with `404` and `400`; a token of the invitation root permits
  the group within the scope, not the one outside it, and nothing with a foreign `node`;
  after `admin.revocations.put` with its revocation, `403`. Without `invite`: `.create` and
  `.root` `400`, `.ls` empty, no folder `invites/`.

Verified in code (Phase 4c, step 4c.2, 0.82, 2026-12-22), in TS, Go and Rust against
the same vectors:
- `vectors/authorizer.json` has 2 more sequences (now 11 with 102 steps), with a
  root with scope `["chat"]` and the same tokens at a root without scope: group within the
  scope allowed (`group_right` and `group_prefix`), group outside `403`, `right` and
  `right_prefix("")` of a root with scope allow nothing, a group from the scope
  that `access.datalog` maps to `admin.status` stays `403`, as does
  `admin.roots.add`; `check if node(…)` with a foreign peer ID `403`. Without a scope, the
  same tokens allow everything except for the foreign `node`.
- `vectors/config.json` has 6 more cases (now 74): roots with scope, 16 groups, 17
  groups, all errors in one object, duplicate and `classic` in profile `pq` with
  scope, `roots` not an array.
- `vectors/schema.json`: new descriptions of `admin.roots.ls` and `.add`.
- Admin API in all three languages over the network: `admin.roots.add` with `groups` (empty,
  duplicate, invalid `400`), without `groups` the scope remains, `admin.roots.ls` with an
  object, a new scope takes effect immediately, it still applies after the restart, after
  `.remove` the token is no longer valid. `alligator node roots add … --group g` and `ls`
  in the command's test.

Verified in code (Phase 4c, step 4c.1, 0.81, 2026-12-22), in TS, Go and Rust against
`vectors/invite.json` (from Go): 8 valid invitations (both profiles, peer ID only, IPv4,
relay, own device with `net`, unknown flag bits) are generated and
read byte-identically, with `code-hash` and `id`; 2 readable but too long ones (16 addresses,
`net` with 200 bytes) are rejected on generation; 3 cases for address selection; 7 aliases (upper
and lower case, surrounding whitespace, links with `alligator://`, a custom scheme and
`https://…#`); 34 invalid ones (including inner whitespace, `static-ek`, code with 15 and 17 bytes,
not deterministic, ticket `alg1`, larger than 1 KB, `net` empty and 257 bytes, deadline and
flags 2^53, `https` link with the invitation in the path or in the query); 4 comparison numbers.
In Rust every generated invitation, written in upper case, fits into a version 10 QR code
(error correction M); the longest (`pq` with relay) has 291 characters.

Verified in code (Phase 4b, step 4b.5, 0.75, 2026-12-21), in Go and Rust 2 more tests each,
in TS one check:
- A and B know each other only via a relay; after `HolePunch`/`node_hole_punch`, A has a
  direct TCP connection to B (correct peer ID, `echo` works) that outlives the one via the relay.
- `node.nat.punch` over TCP returns `403`; candidates with loopback only when listening on
  loopback; multicast, link-local and port 0 are dropped; `dns`, an empty list and 9 entries
  are wrong. In TS `node.nat.punch` returns `404`.
- Found: on Windows a socket may share the port of a listener only if the
  listener also has `SO_REUSEADDR` (otherwise `WSAEACCES`); therefore the node sets it with
  `"nat"` there too.

Verified in code (Phase 4b, step 4b.4, 0.74, 2026-12-21), in TS, Go and Rust 2 more tests
each:
- A node with `"relay": {"use": [...]}` and a token in `held/` holds a
  reservation; a caller dials only the relay address (with its own token for the
  relay) and calls `echo`; `admin.status` shows the relay as reserved and its address
  in the record; `admin.peers` shows the accepted connection with address `relay` and the
  own one to the relay as `out`.
- Parsing relay addresses; not dialable without `tcp`.
- `relay.use` in the vectors of `config.json` (valid, duplicate, wrong form, too many,
  not a list). Found: in JS, `saveHeld` did not create the folder `held/` (Rust and Go
  already did); aligned.

Verified in code (Phase 4b, step 4b.3, 0.73, 2026-12-21), in TS, Go and Rust 2 tests each:
- A target without an address of its own holds a reservation at the relay; a caller sets up, via
  `node.relay.connect`, an inner connection with its own handshake and calls `echo`
  with 40 KB (several items); the inner connection has no IP; graceful close
  works via the relay.
- Without a reservation `503`, to itself `400`, foreign conn-id `404`, without the right `403`;
  a second reservation ends the first normally; without `"serve": true` `404`.
- `relay` in the vectors of `config.json` (on, wrong type, unknown key).

Verified in code (Phase 4b, step 4b.2, 0.72, 2026-12-21), in TS, Go and Rust 3 more tests
each:
- Three helpers check two candidates: one (where the node's own identity is listening) is
  reachable, the other (free port) is not → `public`; only a free port →
  `private`; the same address again right away → `429` from all, hence `unknown`;
  only 2 helpers → `unknown` without a check. The same peer ID counts as one helper (Go, TS).
- Loopback is not a candidate; candidates and new record per E2 and E4 with fixed
  addresses; `admin.status` shows `reach` and `addresses`.

Verified in code (Phase 4b, step 4b.1, 0.71, 2026-12-21), in TS, Go and Rust 3 tests each:
- An admitted peer without a right for any application method calls `node.nat.observed`
  and gets `/ip4/127.0.0.1/tcp/<Port>`; with an argument `400`.
- `node.nat.dialback`: without argument and with `/dns/…` `400`, with a foreign IP `403`;
  to a node with the caller's identity `true`, immediately afterwards `429`; a
  different caller to the same address (where a different identity is listening) `false`.
- `"nat": false` removes both methods (`404`); IPv4 in IPv6 becomes `ip4`.
- `nat` in the vectors of `config.json` (on, off, wrong type).

Verified in code (liveness, 0.70, 2026-12-21), in TS, Go and Rust 8 tests each:
- `$ping` answers `null`, with arguments `400`.
- Peer disappears while a call is open (TCP proxy that swallows everything without
  closing): the call ends after `pingAfter + pingTimeout` with `502`, the connection
  is closed. Without ping the same call hangs (cross-check in Rust).
- Live peer with a call that is idle for 600 ms: pings go out, are
  answered, the connection remains. Idle connection: no message.
- Handler hangs: `504` after the maximum duration, handler cancelled, slot free again;
  `timeoutS` from `$describe` takes precedence over the default.
- Reader grants no credits: a stream without `timeoutS` survives a 1.5 s pause with a short
  default; with `timeoutS: 1` it ends with `504`.
- Keepalive switched on (Rust reads it back from the socket); `limits.handlerTimeoutS` in
  the vectors of `config.json`.

Verified in code (graceful close, 0.69, 2026-12-21):
- In TS, Go and Rust: a `NOTIFY` directly before the graceful close arrives, over TCP and
  over the local transport (named pipe); with a hard close the same test fails.
  Over the pipe, closing takes less than a second (not until the deadline).
- `alligator node call` with notify without the detour via `$describe`.

Verified in code (streams in `node call`, 0.68, 2026-12-21):
- `alligator node call` against two running nodes (Node engine with a module of all kinds):
  source as lines and bytes into a file, sink from standard input and from a
  file in chunks, duplex with responses and result, notify arrives; wrong
  combinations of `--in`/`--out`, missing file; the same balanced with `--balance`.

Verified in code (scope per root, 0.96, 2026-12-22):
- Configuration: `vectors/config.json` with 85 cases (11 new for `roots` with scope: text,
  object without `scope`, both lists, only `groups`, empty lists, `""` as prefix with a
  warning, duplicate ID in both forms, unknown key, wrong name, 33 prefixes,
  not an object), checked form identical in TS, Go and Rust.
- Authorizer: vectors from `js/examples/authorizer-vectors.ts --scopes`: method within and
  outside the scope, `right_prefix("")` only within the scope, group within and outside,
  own fact in the token without effect, empty lists admitted but `403`,
  `admin.roots.add` forbidden despite `right(…)`, `adminRemote` and prefix, removing the scope
  takes effect immediately; same results in all three languages.
- Admin API in TS, Go and Rust over the network: add a root with scope, `admin.roots.info`,
  call outside `403`, a root with scope cannot reach `admin.roots.scope`, remove the
  scope, `add` on an existing root changes nothing, `404`, `400` (wrong name,
  unknown key), `node.json` written per BR1 and effective after restart.
- Command: `node roots ls/add/scope` and `node check` (warning for `""`, the notice counts only
  roots without scope) against a real node (`cli/tests/cli.rs`). App: Rust part against
  a real node (`roots.info`, `roots.scope`), UI tests for column, editing and
  notice; the running app has not been checked by hand.
- Interop: servers in TS, Go and Rust with a partner root with scope as the only root,
  example from 8.9 from every client: with all prefixes and the group allowed, without
  `echo`, `echo` fails, without the group `contacts.put` fails, identical in all nine
  pairs (`interop/run.ts`); balanced call `zone:ch` in all three languages: a
  foreign root with scope `zone:us` does not attest `zone:ch`, with `zone:ch` it does
  (`interop/balance.ts`).
- Unified with the roots with scope from 4c.2 (PLANUNG ZB1, 2026-12-22):
  `vectors/config.json` with 122 configurations (the form `{"id", "groups"}` is an
  error), `vectors/authorizer.json` with the sequences from `--groups`, `--scopes` and
  `--extend-scope` (a token with `allowed_group($g) <- group($g)` reaches neither `status`
  nor `admin.status`); admin API "roots with group rights only" in TS, Go and Rust
  (`{"prefixes": [], "groups": G}`: group rights apply, direct rights and `admin.*`
  do not, `admin.roots.add` without scope leaves it in place); invitation root and own
  devices with this scope (device tests in all three languages, `interop/invite.ts`,
  `interop/devices.ts`).

Verified in code (Phase 4e, step 4e.6 groups and zones, 0.95, 2026-12-22):
- Selection: `vectors/balance.json` with 24 selection and 35 parsing cases for `groups`
  (simple and AND form, default, reason `groups`), identical in TS, Go and Rust.
- Proof: `tokenGroups` and `peerGroups` with cache, vectors from
  `js/examples/authorizer-vectors.ts --groups` (expired, restricted, only in the
  attenuation block, foreign root, `trustGroupsFrom`, revocation).
- Against real nodes in all three languages: `must` `zone:ch` selects only providers with a
  matching token of one of its own roots, not even after `429` or a pause; default cannot be
  bypassed; `$describe` without token, foreign or self-signed root, connection without `access`
  → not selected; token effective on an open connection after `admin.tokens.put`,
  `admin.status.groups`; config vectors for `trustGroupsFrom`.
- Command: `--group`, `--root`, `--trust-groups-from`, column `groups`, notices
  (`cli/tests/cli.rs`); interop `interop/balance.ts` "Zones (4e.6)": callers in TS, Go and
  Rust receive responses only from the `zone:ch` providers.
- App: Rust part against two real nodes (candidates with zones, a balanced call with `zone:ch`
  hits only the matching one, without a root `503`), UI tests for fields and display. The UI
  in the running app has not been checked by hand.
- Findings: a responder did not present its tokens in the HELLO_R (now 8.7); the first
  balanced call came before the other side's tokens (the balancer now waits for them).

Verified in code (Phase 4e, step 4e.5 app, 0.67, 2026-12-21):
- Rust part of the app against two nodes with `"load": true`: ranking with load and handle,
  a requirement that none satisfies (both `must`), wrong JSON, round-robin with the
  responding node, `503` without a matching provider. `onChoose` in the tests of the three
  libraries.
- UI: utilization, tiers, bottleneck and requirement tested as pure functions; in the
  real app two connected nodes, candidates with bars, balanced call, node
  skipped according to requirement, utilization on the node cards.

Verified in code (Phase 4e, step 4e.4 command and interop, 0.66, 2026-12-21):
- `interop/balance.ts` (also at the end of `interop/run.ts`): one caller each in TS, Go and
  Rust distributes 9 calls round-robin over providers in all three languages (with
  `node.load.watch`), one that answers with `429`, and one without a reachable address.
  All three output the same line: 9 responses from ts, go and rust, the overloaded
  provider `avoid`, the failed one `paused`.
- `alligator node call --balance` against two running nodes (Node engine with module):
  alternating round-robin, with `--mode key` always the same node, `--candidates` with load
  (`open/64`), a wrong `--mode` with a message, a stopped node is reported and
  skipped.

Verified in code (Phase 4e, step 4e.3 balanced calls, 0.65, 2026-12-21):
- `balancedCall`, `balancedSource`, `balancedSink`, `balancedDuplex` and `balancedNotify`
  in TS, Go and Rust against real nodes: round-robin reaches every provider; the load comes
  from `node.load.watch` (with `hw`), a node without `"load": true` stays without load; an
  unsatisfiable `must` and an unknown method return `503`; the same key ends up
  at the same provider. `429` continues at the other provider, the first is avoided for 5 s;
  `500` is not retried without `idempotent`, after 3 errors the
  provider is paused, with `idempotent` it continues elsewhere. `only` with a list selects only
  these and sets up the connection once. A stream that ends with `429` before the first item
  continues at the other provider.

Verified in code (Phase 4e, step 4e.2 load reports, 0.64, 2026-12-21):
- `node.load.get` and `node.load.watch` in TS, Go and Rust with `alligator run` or `runNode`, only
  with `"load": true`: `max` from `limits.inboundCalls`, `hw` from `node.json`, `net` in
  steps of 10 % of `hw.net.up`, no GPU values; rights for `admin.*` only give
  `403`, a right of its own for `node.load.get` suffices for that, but not for `node.load.watch`;
  a second `node.load.watch` on the same connection `429`; without `load` `404`. Bandwidth
  measurement with a fixed clock (700 KB/s free after 300 KB in 1 s at 1000 KB/s) and the
  "noticeably" rule identical in all three languages. CPU and RAM measured on Windows and Linux,
  otherwise omitted. Own methods beginning with `admin.` or `node.` are rejected
  at startup.
- `node.json` with `load` and `hw`: 8 new cases in `vectors/config.json`; `load` without
  `ram` and `net` in `vectors/balance.json`.

Verified in code (Phase 4e, step 4e.1 selection, 0.63, 2026-12-21):
- Selection as pure functions in TS, Go and Rust (`balance.ts`, `balance.go`,
  `balance.rs`), identical according to `vectors/balance.json`: 15 selection cases (filtering by
  `must`, tiers, `cost`, drawing with fixed random numbers, fixed by key, round-robin,
  GPU without hardware, outdated report, measured duration, keys of later
  versions), 19 parsing cases (`load` without `cpu`, points not a power of two times 25, form
  from 0.8, unknown fields), 5 failure sequences (pause, probe call, `429`),
  36 responses on retrying and the moving average.

Verified in code (step 5.7, addendum 0.62, 2026-12-21):
- `union` and `media` identical in TS, Go and Rust; `vectors/schema.json` with 6 new
  cases and 10 new schemas (a shape matches, no shape matches, union in a tuple, union with
  `enum`, `media` on `bytes`, on `str`, wrong media type, empty list, union without shapes).
- App: forms built recursively from the schema (entries, optional fields, shape of a union,
  bytes from files only in the formats of `media`, check of the first bytes, also
  for files as a stream via `file_head` in the Rust part); secrets masked, setting
  "Hide IDs" (IDs verdecken). Demonstrated with a node in TS with sample methods: profile with
  optional fields, a ZIP to a method for images rejected, 200 KB uploaded as PNG in
  chunks.
- App: center area per workspace (network: selected node with tiles and live history,
  below it the selected method; operation: `node.json`; signing: issue a token;
  access: status), icons in the workspace bar; overview with cards per
  node (connections, open calls from `admin.peers`, uptime, profile, live curve),
  latest events from `admin.log`, tokens expiring soon, unlocked roots with a
  countdown and the last output line of started nodes.

Verified in code (Phase 5, step 5.7 UI, 0.61, 2026-12-21):
- App: overview as start page (key figures, warnings, nodes with live curve, network graph),
  status bar, command palette (Ctrl+K), message history, wizard "First network" (Erstes Netz),
  forms from `$describe`, files over streams (11), panel "Issued" (Ausgestellt) (timeline,
  rights matrix), peer icons and nicknames, filtering by kind in the log.
- Rust part of the app, test `files_over_streams`: 100,000 bytes as kind 1 in four chunks
  (result 100,000), the same file as kind 3 there and back into a file (identical), items
  instead of a file, kind 2 with 5,500 bytes into a file, missing input file as an error without
  a call; saving and loading bytes, above 60 KB `fileTooBig`.
- App acceptance extended: upload and download a file via a node in TS,
  overview (one dot per node, connections, status bar) and the revoked token in
  the timeline, per profile.

Verified in code (Phase 5, step 5.6 acceptance, 0.60, 2026-12-21):
- Acceptance in the real app (`npm run acceptance` in `ui/`: the app with a DevTools port on
  127.0.0.1, clicks and input like a human), per profile `pq` and `classic` in a
  fresh folder, 50 steps, passed: root file created; three nodes (TS with its own
  module, Go, Rust) created in the app, `"mdns": false` set in the editor, started and
  connected locally; roots read and `limits.admissionS` changed; tickets created; a
  token for the app (`admin.` and `hello`) issued. Over the network without a token after about
  10 s "not admitted" (nicht zugelassen), with a token `admin.status` and `hello` allowed,
  `admin.roots.ls` `403` (takeover protection, 11.1). Token revoked in the app, the revocation
  given to each node locally; afterwards every call over the open connections `403` (8.10). Calls
  over the network about 110 ms.
- Findings (PLANUNG 62): own peer ID not visible (AP1), "502" instead of "not
  admitted" (nicht zugelassen) (AP2, now 11), no confirmation after connecting (AP3), 403 as
  an error message instead of in the panel (AP4), messages covered buttons (AP5), remembered path
  of a deleted `node.json` (AP7); all fixed in the app, AP5 only mitigated. In addition,
  on request, IDs, passphrases and tokens with eye and copy (AP8).

Verified in code (Phase 5, step 5.5, 0.59, 2026-12-21):
- Installer: NSIS via the Tauri bundler (`npm run bundle` in `ui/`), for the current
  user without admin rights, German and English, with `alligator` next to the app; about
  7 MB. Installed silently (`/S`), the installed app started, cleanly uninstalled
  (no folder, no entry under "Apps", no autostart value, no start menu entry remains).
- Update actually run through: 0.1.1 signed with a release root in profile `pq`
  (`alligator release sign`, 3.7 KB), address and trust anchor configured in the
  installed 0.1.0, "Check for updates" (Nach Updates suchen) found 0.1.1 with text and size;
  "Install and restart" (Installieren und neu starten) downloaded, checked size and SHA-256,
  started the installer with `/P /UPDATE /R` – afterwards 0.1.1 was running with the same
  settings and found no newer version.
- Rejected in the test: wrong root, missing or wrong pq key, one flipped
  byte, a revocation as an update and an update as a revocation, version not greater,
  `1.2` and leading zeros, missing target, wrong size, wrong hash with the same
  size.
- Autostart: the switch sets and removes the value under `…\CurrentVersion\Run`; started with
  `--autostart`, the window stays hidden and the node with "Start with the app" (Mit der App
  starten) runs.
- Job object: `alligator run` with the Node.js engine killed hard – the engine ends with it
  (previously it kept running; the test failed without the job object).
- Tests: Rust 188, clippy without findings; app services 25; interop admin 63 checks and
  acceptance 3b 81.

Verified in code (Phase 5, step 5.4, 0.58, 2026-12-21):
- Nodes from the app: Rust in the app's process (`run_node`), Node.js and Go as
  child processes without a console window with the same start line as `alligator run` (11);
  states starting, running, stopped, exited (with exit code) and error; the engine's stdout and
  stderr as output (at most 1000 lines per node). Newly shared in the
  library: `engine.rs` (read the start line, find `@alligator/core`), `node_init_json`
  and `node_config_schema`; `alligator run` and `alligator node init` use them too.
- Checked in the app: new node (`node.seed`, `node.json`, `access.datalog`) on
  127.0.0.1 with port 0; `"mdns": "nein"` underlined in the editor (schema) and reported by the
  check, saving rejected; saved after correction; started with Rust,
  connected over the local transport (17 methods), stopped; Node.js without a reachable
  `@alligator/core` rejected with a clear message, started with a specified program.
  Closing the window with a running node only hides it; the node kept running.
- In the test of the Rust part all three engines against real nodes, plus a child process that
  exits with code 4, an engine that exits with code 3 without a start line, and all
  error codes of the inputs.
- Open: on Windows child processes are not attached to a job object; if the app crashes,
  they keep running (step 5.5, resolved there).
- Tests: Rust 180, clippy without findings; app services 25; interop admin 63 checks and acceptance 3b 81.

Verified in code (Phase 5, step 5.3, 0.57, 2026-12-21):
- Signing in the app: create and unlock a root file, issue, check
  (Datalog in the editor, ML-DSA seal), attenuate and revoke tokens, tickets from `node.json`
  with a QR code as SVG. All in the Rust part of the app with the same library functions as
  `alligator root|token|ticket` and the same files (`.root`, `.root.id`,
  `.root.revocations`, `revocation-<seq>.rev`); newly shared in the library:
  `revoke_logged`, `qr_svg`, `multiaddr_unspecified`.
- The passphrase goes to the Rust part once and is cleared in the form right away; an
  unlocked root locks itself after 15 minutes without use and is gone after a restart
  of the app. Argon2id and ML-DSA run outside the UI thread.
- Against a real node: wrong passphrase rejected, token for the node
  issued and handed to it (`node tokens ls` shows it), checked (seal valid),
  revoked, revocation handed to the node (then lies in `revocations/`); ticket with and
  without the static ML-KEM key (QR version 6 and 31 respectively, with the note "large" (groß)).
- Monaco only with editor and JSON (a chunk of about 3.5 MB, loaded only when opened);
  Datalog with its own syntax highlighting; arguments in the method panel also in the editor.
- Finding 1: a pq root that a node knew only by root ID became verifiable through
  `admin.roots.add` with `root-pq-key` only after a restart; until then revocations were
  rejected with `root`. Fixed in Rust, Go and TS (11.4), with tests.
- Finding 2: `ticket create` took over `/ip4/127.0.0.1/tcp/0` from `listen`; port 0 now counts,
  like `0.0.0.0`, as unusable (11).
- The app now starts in light mode; dark mode remains switchable, a saved choice applies.
- Tests: Rust 179, clippy without findings; Go and TS 165 green; app services 23; interop admin
  63 checks and acceptance 3b 81.

Verified in code (Phase 5, step 5.2, 0.56, 2026-12-21):
- Live views of the app: `admin.peers` and `admin.log` with `live` as streams. The Rust part
  reads each stream in a task of its own and sends the events `{"item"}`,
  `{"end"}` or `{"error"}` as JSON text over a Tauri channel; closing the view
  cancels the stream (ERROR 499 at the node), disconnecting ends all streams of the connection.
- Against a real node: a second connection from `alligator node peers --live`
  appeared in the Peers view and disappeared when it ended; a token of a foreign root
  over the network appeared in the log immediately (`token … root`, `rejected … admission`).
- Workspace "Access" (Zugang) with roots, groups, tokens, revocations, configuration and
  privacy. Root IDs, tokens, revocation files and peer IDs are read by the Rust part
  (command `admin`), the UI passes on only texts and paths. A root and a group set via
  the app are shown by `alligator node roots|groups ls` right away.
- In the method panel, source streams (kind 2) can be started and stopped.
- Tests: app Rust 4 (streams live/end/error/cancellation, all admin actions), app services 20
  without a browser.

Verified in code (Phase 5, step 5.1, 0.55, 2026-12-21):
- Desktop app `alligator-ui` (Tauri 2, React 19, Fluent UI v9) in `ui/`: shell, services and
  extensions in one shell with docks; green theme,
  dark mode by default, switchable to light; texts in German and English.
- Against a real Rust node over the local transport: connect, `admin.status`,
  17 methods from `$describe` with kind and schema, call with JSON arguments; the
  order of the keys is preserved because the Tauri commands return JSON text. Keys
  and seeds stay in the Rust part (own identity `identity.seed` in the app data folder).
- New library module `admin_client` (target, connection with retry, JSON ⇄ CBOR,
  `describe_methods`), used by `alligator node …` and the app; `alligator ui`.
- Tests: Rust 175 (of which `admin_client` 3, app 3, command 12 and 12), clippy without
  findings; Go and TS 165 green; app services 14 tests without a browser (`node --test`).
- Finding: Tauri appends a nonce to `style-src`, then `'unsafe-inline'` no longer applies and
  Fluent's styles are missing; hence `dangerousDisableAssetCspModification: ["style-src"]`
  (scripts remain with a nonce or `'self'`).

Verified in code (folders restructured, 0.54, 2026-12-21):
- Without `core/`: `spec/`, `js/`, `go/`, `rust/`, `cli/`, `interop/`, `examples/`, all with
  `git mv`; Rust workspace in the root folder (library and command as separate crates).
- After the restructuring: Rust 168 (library and `cli/`), clippy without findings; Go (gofmt, vet,
  tests) and TS 165 green; full interop green (18 combinations, acceptances 3 and 3b,
  `$lookup`, pkarr 24, mDNS 24, admin 63 checks).

Verified in code (`alligator` in Rust, 2026-12-21):
- The program `alligator` is written in Rust (`rust/src/bin/alligator/`) and replaces the
  TS version; texts (German and English), options and file formats are identical.
  Cross-checks: TS decrypts root files from Rust and vice versa (same root ID),
  reads tokens, seals and attenuations from Rust, verifies revocations from Rust and appends
  to their list; Datalog texts of rights and attenuations are identical character for
  character (`vectors/rootfile.json`). The QR code is identical module for module to
  TS, including mask and terminal output (`vectors/qr.json`, 10 cases up to version 40).
- `alligator run --engine rust|node|go`: Rust in-process (`run_node`), Node.js with
  TS modules via `@alligator/core/bin/node`, Go via `alligator-node` (`RunNode`);
  all three tested with `node status`, `node methods`, `node call` (schema error → 400).
- Tests: Rust 168 (of which command 11 and 12 unit tests), Go (with `RunNode`), TS 165;
  cross-language `interop/admin.ts`: `alligator node …` against nodes in TS, Go and
  Rust (63 checks, 14 identical lines) and acceptance 3b (81 checks, 37 identical lines);
  full interop green.
- Findings: `parse_date_ms` accepted zones such as `+1:00` (fixed); JSON objects in the
  output keep their order as in TS (`node methods --schema`, `config get`);
  without `"mdns": false`, a `node init` configuration starts mDNS via multicast (default
  according to 11.4), so tests turn it off.

Verified in code (command `alligator`, 2026-12-21):
- `alligator-admin` is now called `alligator` (package and program), with the new command
  `alligator run [node.json] [--module datei.ts]…`: node from `node.json` via `runNode`
  (TS) with admin API on all `listen` addresses, local transport, mDNS and pkarr as
  configured, plus the methods of the modules. Output: peer ID, addresses, local path,
  discovery; errors in handlers go to stderr; Ctrl+C or SIGTERM closes connections
  and listeners.
- Tested in-process (module with schema, `node status|methods|call` against the node,
  wrong argument → 400, module without `methods` → error) and as a separate program.
- Finding: `runNode.close()` had to close the open connections itself; otherwise
  `server.close()` waits for them.

Verified in code (checking outputs, 2026-12-21):
- Shared vectors `vectors/output.json` (13 cases: wrong result, field in the result,
  unknown field, `null` instead of a number, `enum`, first and later item, path in the item,
  items good and result wrong, `sink`, without schemas) in all three languages, each over
  a real connection: the callee checks (a caller without `validate` sees the items
  before the error and then `ERROR 500` without text, the hook sees the location) and the caller
  checks (callee without checking, same number of items, local message).
- API: TS `checkOutput: false` in the configuration, `{ validate: true }` on `call`,
  `source`, `sink`, `duplex`, errors with code `schema`; Go `RPCConfig.SkipOutputCheck`,
  `WithValidate(ctx)`, error `*SchemaError`; Rust `RpcConfig.check_output`,
  `CallOptions { validate }` with `call_with`, `source_with`, `sink_with`, `duplex_with`,
  error `CallError` with the local-only code `CODE_SCHEMA` (600, is never sent, 6.4).
- The admin methods of all three languages conform to their own schemas (all tests with
  checking enabled are green). `alligator-admin node methods --schema` shows `args`,
  `input`, `item` and `result`.
- Finding: `$describe` is cached per connection, not per manifest hash:
  the hash covers only names and kinds, not the descriptions.
- New in TS: `runNode(path, { methods })`: a node from `node.json` with its own methods,
  admin API, all `listen` addresses, local transport, mDNS and pkarr (basis for
  `alligator run`).
- All tests green (Go, TS 165, Rust 134, admin 17, all with output checking
  enabled); full interop still green.
- Finding: `alligator-admin node methods` looked for `$describe` in the manifest, where
  protocol methods are not listed (7.1); now via the direct call.

Verified in code (admin German and English, 2026-12-21):
- `alligator-admin` produces all output for humans via a catalog (about 90 messages, each in
  German and English with identical placeholders, checked in the test). The language comes from
  `--lang`, `ALLIGATOR_LANG`, `LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE` (without `C` and
  `POSIX`) and otherwise from the system language; `de…` means German, everything else English.
  Errors carry a key and are translated only on output.
- No more German arguments: `token revoke --until` (previously `--bis`), target kind
  `network` in `admin.target.json`, field `until` of revocations in all three languages and
  in the vectors. The admin now rejects unknown options (previously silently ignored).
- New: `node methods`: functions and streams of the node with kind and description from
  `$manifest` and `$describe` (7). Whether a call is permitted is still decided by the
  node at call time.

Verified in code (renaming and English, 2026-12-21):
- Folder `core/` instead of `wire/`; Go module and package `alligator`, Rust crate `alligator`,
  JS package `@alligator/core`; `alligator-admin` includes `@alligator/core`.
- All protocol strings `alligator/2 …` (prologue, `net`, `addr`, `revoke`, `seal`, `mldsa`,
  `mlkem`, `pq`); all vectors regenerated and identical in all three languages.
- Keys of `admin.status`, `admin.peers`, `admin.privacy.*` and argument names in
  `$describe` in English (Appendix C); direction `in`/`out`, local address `local`.
- Comments, identifiers, test names, error texts and vector descriptions in English; the
  outputs of `alligator-admin` remain German for now (next step: German and
  English according to system language).
- All tests green (Go, TS 162, Rust 132, admin 13 with acceptance across all three languages);
  full interop with English messages ("all 18 combinations passed", "Phase 3
  acceptance passed", `$lookup`, pkarr and mDNS 24 checks each); error texts that are
  compared (admin errors, `$describe`) are identical in all three languages.
- Finding: the tests expected the keys of `admin.status` and `privacy-export` in
  the sort order of the German names; with the English ones the order changes.

Verified in code (pkarr, 2026-12-21):
- z-base32, name, key `k`, BEP44 form, payload and parsing in all three languages
  with `vectors/pkarr.json` (4 payloads byte-identical, also pq and TXT in two parts;
  22 cases for opening with all seven errors).
- Interop with a test relay on 127.0.0.1 (no public relays, no DHT):
  every server publishes, every client finds it and calls `echo`
  (18 combinations); per server once without `--dial-loopback` (loopback discarded) and
  with a wrong `appKey` (`decrypt`).
- Relay: older payload 409, foreign signature 400, the same one again 204.
- Key `pkarr` in `node.json` with new code `conflict` (`vectors/config.json`
  now 46 cases).

Verified in code (mDNS, 2026-12-21):
- Blinded ID, query, response and parsing in all three languages with `vectors/mdns.json`
  (3 network keys, 7 IDs, 13 responses, 8 results also with a foreign, compressed
  response, 13 invalid messages); responses byte-identical.
- Interop on Windows via unicast on loopback (no multicast, no
  firewall prompt): 18 combinations, per server once with a wrong `appKey` with no
  response.
- Real multicast in Kubernetes (`interop/k8s-mdns.ts`): all three peers in one pod
  on `224.0.0.251:5353` (shared port with `SO_REUSEADDR`), each finds each via
  the pod IP, both profiles.
- Searcher's clock set back one day: found via the neighboring days.
- Key `mdns` in `node.json` (`vectors/config.json` now 40 cases).
- **Finding in interop**: the test of the nodes from `node.json` failed in profile `pq` depending
  on the position of the one-second window: the clients came faster than `handshakeRate` (10 per
  second and IP, 9.2) allows, audit `rejected:rate`. The node behaved correctly;
  the test now sets the limit high.

Verified in code (`$lookup`, 2026-12-21):
- Own record, `$lookup` and address ranges in all three languages with
  `vectors/lookup.json` (34 addresses, 6 steps of the own record with the clock set
  back and address change, record byte-identical). `announce` in `node.json` (11.4,
  `vectors/config.json` now 39 cases).
- Interop "A finds C via B": C registers with B, A asks B; B fetches C's record over
  the connection from C (one hop). 18 combinations (both profiles, all pairs B, C),
  A dials the address and calls `echo`; without `--dial-loopback` the
  loopback address is dropped.
- **Finding**: the hop initially hung until the deadline: B is the responder on the connection
  from C and may send only after C has sent something (4). Now B takes only
  connections on which it may send (7.1).
- Test peers accept multiaddrs with `--connect`, as does `alligator-admin` with `--addr`
  (several separated by commas, Happy Eyeballs).
- Real addresses behind NAT come with Phase 4b (Kubernetes).

Verified in code (configuration, audit, revocations, schemas, 2026-12-21):
- `local` in `node.json` (11.4) in all three languages and in the admin: path relative to
  `node.json`, on Windows only named pipes, `false` turns it off
  (`vectors/config.json`, 34 cases).
- Audit log: a timer (hourly, does not keep the process alive) cleans up when the
  last cleanup was 24 h ago; daily files with a broken tail are truncated, completely
  unreadable ones deleted (14.3, 11.4). Tested with mock timers (JS) and broken files
  in all three languages.
- Revocations: gapless `seq` per root, queried from there; vectors
  `revocation.json` with `gapless` steps. Entries deleted after `until` also disappear
  from the authorizer (8.8).
- Schemas: checking of the schemas themselves (`wellformed`, 24 cases) and of the descriptions
  (`describes`, 4 cases) in `vectors/schema.json`; all 15 descriptions of the admin API
  are valid. A service with a broken schema cannot be created; items are checked against
  `input`, the first violation returns `400 input…` (tested in all three languages).
- JS: `connectAddrs` now cancels the remaining attempts immediately after the winner (previously
  they ran until the handshake deadline) and takes an `AbortSignal`; likewise `connectHello`.
- Full interop green afterwards (all combinations, both profiles).

Verified in code (ML-DSA-65 in Rust, 2026-12-21):
- Rust verifies seals (8.11) and revocations in profile `pq` (`COSE_Sign` with Ed25519 and
  ML-DSA-65, header `{1: -49}`) with the crate `ml-dsa` 0.1.3; the node's own root is
  hybrid in profile `pq`. The deterministic seal from the seed is byte for byte the same
  as in JS (`sealToken(…, { deterministic: true })`). All pq sequences from
  `authorizer.json` and all pq entries from `revocation.json` now hold in Rust too.
- `authorizer.json` has a new pq sequence: keys of another root (`seal`)
  and an attenuated copy with the seal of the original (`ok`). Regenerated with
  `node examples/authorizer-vectors.ts … --extend` (appended only).
- The revocation store takes over a root's ML-DSA key from the authorizer
  as soon as the latter knows it from a valid token (before every query, all three
  languages). Previously a node with a pq root from `roots` (without a `.pq` file) could not
  accept any pq revocation.
- The test peers also accept the text form `alt1…` with `--token`. Interop now checks
  access, revocation, audit log and the acceptances of Phase 3 and 3b in both
  profiles (9 combinations each, all green).
- **Found**: if the ML-DSA key of a pq root was missing at startup, the
  store discarded the stored pq revocations but kept `maxSeq` from the file. The
  node never fetched them again, and revoked tokens were valid again after the restart.
  Now the node reads `roots/<root-id>.pq` before `revocations/`, unverified entries
  wait, and learned keys are stored (11.4). Without a key, all three now answer
  `root` instead of `invalid`, as 11.4 requires.
- **Found**: in profile `pq` a warm connection with a token cost 34 instead of 17 bytes more on
  first contact: the `token-ref`s were also in the HELLO of the
  fetch connection, which carries no frames. Now they are omitted there (4.1, SHOULD).
- **Found**: when learning the key, the Rust node took the locks of
  authorizer and revocation store in the reverse order of the revocation
  query. After the first token in profile `pq` it hung. Now everywhere the
  store first, then the authorizer.
- `metadata` in `node.json` (11.4) in all three languages: checked like the limits
  (integer 0–2, `vectors/config.json`), in `admin.config.get` and `.set` and in the schema
  of `admin.config.set`. A node from the file offers the level in the HELLO; it rejects
  level 2 at startup as long as it is not implemented (Phase 2b).

Verified in code (open points, 2026-12-21):
- Token text form (11.2): `tokens.json` has `token_text` (4 valid texts, 8 invalid:
  non-zero padding bits, padding, prefix of a ticket, inner spaces); Go now
  compares the re-encoding, as for peer ID and ticket.
- `js/examples/revocation-vectors.ts` signs ML-DSA deterministically
  (`signRevocation(…, { deterministic: true })`); `revocation.json` is reproducible
  (the entries in profile `pq` changed once in the process).
- CALLs wait for the tokens from the HELLO (8.7), in all three implementations;
  previously a call under load occasionally got `403`.
- Datalog: if evaluation ends because of time, it is repeated once (9.2), in
  all three implementations (JS `run_limit`/`timeout`, Go
  `ErrWorldRunLimitTimeout`, Rust `RunLimit::Timeout`). A test with a 300 ms deadline is
  set to 1 s. The TS suite was green 8 out of 8 times afterwards.

Verified in code (step 4.4, 2026-12-21):
- Tickets (2) in all three implementations against `vectors/ticket.json` (from Go):
  7 valid ones (classic and pq, with and without `static-ek`, 16 addresses, relay, local
  address) generated byte-identically, 3 aliases (upper case, mixed, surrounding whitespace),
  27 invalid ones.
- `alligator-admin ticket create [node.json] [--addr …] [--static-ek] [--qr]` and
  `ticket show <ticket|datei> [--qr]`; without `--addr` the listen addresses except
  `0.0.0.0`/`::`. QR encoder without a library (`admin/src/qr.ts`), checked against values
  from ISO/IEC 18004 and with an independent decoder in the test.

Verified in code (Ed25519 rule from 1, 2026-12-21):
- Peer IDs and root IDs with a torsion component are rejected in all three implementations
  (`[L]A = O`; Go via `[L−1]A + A`, Rust `is_torsion_free`, JS
  `isTorsionFree`). `vectors/identity.json`: B + T for T of order 2, 4 and 8.
- JS verifies Ed25519 for records and revocations with `verifyEd25519`, which computes the
  equation without cofactor itself, like Go: `s < L`, `encode([s]B − [k]A)` byte-identical to R
  (corrected in 0.42; at first noble with `zip215: false` and R without torsion component,
  which cost a second expensive check). JS remembers verified keys (4096),
  because `isTorsionFree` costs about 2.3 ms in noble. New invalid cases that are valid only
  with cofactor: in `address-record.json` R with torsion component and peer ID with
  torsion component, in `revocation.json` R with torsion component.
- The fuzz corpus from Go contained a HELLO with a random curve point as
  key (torsion component); it is now invalid in all three languages, the
  expectation in `fuzz-corpus.json` has been regenerated (only this entry changed).
- `js/examples/revocation-vectors.ts` does not generate the cases in profile `pq`
  reproducibly (ML-DSA signs in a randomized way); the new case was therefore
  inserted, the other entries remained unchanged.

Verified in code (step 4.3, 2026-12-21):
- Address records (2) in all three implementations against
  `vectors/address-record.json` (from Go): 6 valid records generated byte-identically
  (classic, pq with and without `static-ek`, 16 addresses, relay address), 35 invalid ones,
  the edge case R = neutral element, 3 sequences for the store (highest `seq`,
  future and expiry, full store).
- Ed25519: Go `crypto/ed25519` and Rust `verify` (not `verify_strict`) verify without
  cofactor; JS (noble) only with cofactor and here with `zip215: false`.

Verified in code (step 4.2, 2026-12-21):
- Multiaddr per 2 in all three implementations without a library, against
  `vectors/multiaddr.json` (from Go): 19 valid forms with bytes and dial target, 9 aliases,
  36 invalid texts, 19 invalid byte sequences. Go (`netip`) and Rust output the canonical
  IPv6 form by themselves, JS with its own formatter; all three identical.
- Happy Eyeballs: if the first attempt hangs, the second wins after 250 ms; after a
  failure the next one starts immediately; a wrong peer at an address is not a
  hit.
- `listen` in `node.json` (11.4) goes through the same parser; `vectors/config.json`
  unchanged and green.
- On Windows a refused connection attempt fails in Rust (tokio) only after
  about 2 s, in Go and Node immediately; with several addresses the stagger absorbs this.

Verified in code (after the Phase 3b acceptance, 2026-12-21):
- Local transport without per-IP limits (9.2, 11.1): for local connections, only
  `connections` and `handshakes` apply in all three implementations; 20 local
  connections at once (above `handshakeRate` and `connectionsPerIp`) get through.
- The command line takes `admin.seed` locally if the file exists (11): `admin.peers`
  shows locally the same peer ID as over the network.

Verified in code (phase 4f, connection manager, 0.111, 2026-12-23):
- `$goaway` and `421` in all three languages: a `CALL` that crosses the `$goaway` gets
  `421`, and the handler did not run; running calls end normally; idleness and graceful
  close send the right reason.
- Pool and setup: concurrent `nodeConnect` dial once; both sides keep the same connection;
  direct takes precedence over relay; two paths via the same relay share one connection.
- Waiting times, limits, permanent peers, hole punching on its own and network change with an
  injected clock and an injected list of interfaces. Every attempt needs a slot under
  `limits.dials`, also with `"connect": false`; an attempt via a relay needs exactly
  one, even if `dials` is 1.
- Balancer: after a test call that says nothing about the provider (`421`, cancellation,
  `notify`), the next call is the test call (`vectors/balance.json`, 7 sequences for
  failures).
- `admin.config.get` shows all keys from 11.4 except `v`, `seed` and `appKey`.

Still open:
- Connection manager: acceptance between the languages in Docker (4f.8), including the order
  of the classes in a real network.
- All libraries understand `$goaway` with reason 3, but none sends it yet: above a limit, a
  node still closes the new connection without `$goaway` (9.2).
- A `CALL` that a node holds back until admission (8.10) does not yet count as open during
  winding down. If the connection closes exactly then, the call ends at the caller with `502`
  instead of `421`.
- A balancer that gets connections from the connection manager instead of dialing itself
  (PLANUNG VM13).
- Read a QR code once with a phone camera (no QR reader on the test machine).
- mDNS over IPv6 (`ff02::fb`): responses contain AAAA, queries are sent only over IPv4.
- mDNS in Rust: with `listen` on `0.0.0.0` only the address of the default route (without a
  library for interfaces); JS and Go list all.
- mDNS in a real LAN with several machines (so far one pod; there is no multicast between pods
  in Kubernetes).
- pkarr: an own relay as a service (so far only the in-memory test relay); in Rust
  `https://` only with TLS (Phase 5).
- Access, erasure and revocations across all nodes of a network (`alligator
  privacy …`, 14.4; revocations to nodes without a connection between them) are still missing;
  so far one node at a time.
- Local transport on Unix: Go checked only with `GOOS=linux go vet`, Rust only
  written (no Linux target installed); only the named pipe has been run. Run it in CI on
  Linux.
- Rate limit for `$revocations` (8.8, MAY) together with the other rate limits.
- CEL: compare libraries in all three languages (same results, cost limit,
  handling of bytes and CBOR values). For the engine in JS first.
- Graph editor: try out Drawflow, Rete.js, LiteGraph.js without a build step.
- Hole punching: success rate with TCP outside the test environment (real routers,
  mobile networks), also for the pure dial mode in TS (since 0.77).
- YubiKey: whether Biscuit blocks can be signed with an Ed25519 key on the
  YubiKey.

## Appendix B: Test vectors (to be created)

- Peer ID: seed → Ed25519 public key → binary peer ID → text form, for both profiles;
  in profile `pq` with the derived ML-KEM key pair (`d ‖ z`, `ek`, hash).
- Ed25519 → X25519 (private and public).
- Complete Noise IK handshake with fixed ephemeral keys, including HELLO payloads.
- Frames: bytes for every frame example.
- Manifest bytes and `manifest-hash` for an example manifest, the empty manifest
  (`80`, hash `fc8447d55641beee0c65d385e8d8539a`) and one whose order by UTF-8 differs
  from the order by UTF-16; since 0.84 IDs at the edge of the protocol's range
  (2^20 − 1 and 2^21 valid, 2^20 and 2^21 − 1 invalid, 7.1).
- CBOR values according to 5.4 (valid and invalid, including non-canonical encodings).
- Address record (with `external_aad`), revocation entry and ticket for an example peer.
- Invitation (`vectors/invite.json`, created): valid, too long, selection of addresses,
  aliases with links, invalid ones, `code-hash`, `id` and comparison number (2, since 0.81);
  since 0.83 records in `invites/` (2 valid, 13 invalid).
- State machine (`vectors/call-states.json`, created): 35 sequences of events for
  caller and callee in kind 0 to 3 with frames, notification to the application,
  state and credits after each step. The expectations are computed by a separate model
  (`vectors/call-states.py`), not by one of the three implementations.
- Profile `pq` (`vectors/noise-ik-pq.json`, created): complete handshake with fixed
  ephemeral keys and fixed ML-KEM randomness, with HELLOs, `h`, `k1`, `k2`, `ss-e`, `ss-r`,
  `ss-i`, `k1'` and `k2'`, for five cases: both keys known, first contact with
  `static-ek-i`, fetching of `static-ek-r`, responder does not know `ek-i`, both known at
  level 1. Order of the ML-KEM randomness: initiator 64 bytes KeyGen (`d ‖ z`), then
  32 bytes Encaps to `ek-r`; responder 32 bytes Encaps to `kem-ek`, then 32 bytes to `ek-i`.
- Metadata: Padmé target sizes for a list of lengths; message with `PAD`; HELLO with
  0 and 8 `token-ref`s of the same size; plaintext at level 2; blinded mDNS ID and
  encrypted pkarr entry for an example `appKey`.
- Root ID, ML-DSA-65 seal and revocation with two signatures.
- Token text (`alt1…`), key file of the root with fixed passphrase and fixed salt.
- Biscuit (created): precheck according to 8.2 with the allowlist for v3.0
  (`vectors/token-precheck.json`, 25 cases); tokens and revocation (profile `classic`) from
  `alligator` with decisions according to 8.5 (`vectors/tokens.json`).
- Authorizer (`vectors/authorizer.json`, created): runs made up of presenting, calling and
  revoking with expected result and origin from the cache, both profiles; facts
  of a call as Datalog text (8.3), also the token of another peer (result
  `holder`, 8.7). The limits are set to 1000 ms instead of 5 ms so that
  the results do not depend on the load; only the run "time limit exceeded"
  sets 0 ms.
- Revocation (`vectors/revocation.json`, created): 25 entries in both profiles
  (3 valid, 22 invalid: `external_aad`, foreign root, header, encoding, length of the
  ID, order and number of signatures, ML-DSA key) and a run of 15
  steps for the store (results according to 8.8, responses to `since`, deletion
  after `until`).
- Configuration (`vectors/config.json`, created): 24 cases for `node.json` with the
  complete result or all errors (path, code), 14 texts for `access.datalog`
  with facts and canonical text or the line of the error (11.4, 8.4). Since 0.82 also roots
  with a scope, since 0.83 `invite`, since 0.100 `mdns` and `connect` (0.111: 164 cases for
  `node.json`).
- Schemas (`vectors/schema.json`, created): 60 cases (schema as JSON, value as
  CBOR hex) with the first violation (path, reason, message) and the descriptions of the
  23 admin methods (7.2, 9.3, 11.1).
- Privacy: revocation entry with `until`.
- Audit log (`vectors/audit.json`, created): `log-key`, pseudonyms of two peers, 23
  addresses (15 valid with notation and truncation, 8 invalid), 6 entries as CBOR
  and a run of 16 steps (rate 3: discarding, `dropped`, truncating, deleting).
- Relay address as multiaddr; items of `node.relay.connect` as a byte stream with inner
  handshake; `node.nat.punch`/`node.nat.sync` sequence.
- Load balancing: selection by rendezvous hashing for fixed keys and provider lists
  (same choice in all three languages); filtering by `must` and value `f` for examples
  made of `load`, `hw` and `needs`.
- Workflows: flow document with `flow-hash`; order of the steps; CEL expressions with
  expected results in all three languages.
- State machine (Appendix E): sequences of events with expected states and frames.

## Appendix C: CDDL

```cddl
peer-id        = peer-id-classic / peer-id-pq
peer-id-classic = bstr .size 34           ; 0xED 0x01 ‖ Ed25519 public key
peer-id-pq     = bstr .size 68            ; 0x81 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-KEM-ek)
root-id        = peer-id-classic / bstr .size 68   ; pq: 0x82 0x80 0xC0 0x01 ‖ Ed25519-PK ‖ BLAKE2s-256(ML-DSA-pk)
kem-ek         = bstr .size 1184
kem-ct         = bstr .size 1088
hash16         = bstr .size 16
multiaddr      = bstr                     ; binary multiaddr
token-ref      = hash16
manifest-hash  = hash16

features = uint                           ; bits 0–1: metadata level 0–2 (3 invalid), otherwise 0
pad      = bstr

hello-i = hello-i-classic / hello-i-pq
hello-r = hello-r-classic / hello-r-pq
hello-i-classic = [features, peer-id-classic, manifest-hash, ? [* token-ref], ? pad]
hello-r-classic = [features, manifest-hash, ? [* token-ref], ? pad]
; list and pad are distinguishable by type; from metadata level 1 both are mandatory (4)
hello-i-pq      = [features, peer-id-pq, manifest-hash, [* token-ref],
                   kem-ek, kem-ct-r: kem-ct / null, static-ek-i: kem-ek / null, ? pad]
hello-r-pq      = [features, manifest-hash, [* token-ref],
                   kem-ct, kem-ct-i: kem-ct / null, static-ek-r: kem-ek / null, ? pad]
; pq: kem-ek 1184 bytes, kem-ct 1088 bytes; a missing value is CBOR null, an empty
; bstr or one of another length is invalid. Fetch (4.1): kem-ct-r = null and static-ek-i = null
; in HELLO_I; kem-ct-i = null and static-ek-r set in HELLO_R.

frame  = notify / call / item / done / error / credit / pad-frame
notify = [0, method: u53, args: [* any]]
call   = [1, id: u53, method: u53, args: [* any]]
item   = [2, id: u53, value: any]
done   = [3, id: u53, ? result: any]
error  = [4, id: u53, code: u53, ? message: tstr .size (0..1024)]
credit = [5, id: u53, n: u53]
u53    = 0..9007199254740991                ; 2^53 − 1 (5.4)
pad-frame = [6, bstr]

manifest = [* [name: tstr, id: 8..9007199254740991, kind: 0..4]]   ; names unique, strictly sorted, not empty, no leading $

cose-sign1 = [protected: bstr, unprotected: {}, payload: bstr, signature: bstr .size 64]

address-record-payload = [peer-id, seq: 0..9007199254740991, [0*16 multiaddr],
                          ttl: 1..604800, ? static-ek: kem-ek]   ; without static-ek ≤ 1 KB, deterministic (2)
update-payload         = [root: root-id, version: tstr, date: uint, notes: tstr,
                          files: {+ tstr => [url: tstr, sha256: bstr .size 32, size: uint]}]
                          ; signed like a revocation, external_aad "alligator/2 update" (11.5)
revocation-payload     = [root: root-id, seq: uint, revocation-id: bstr .size 64,
                          until: uint]                     ; 0 = forever (8.8)
; deterministically encoded, seq and until ≤ 2^53−1, unprotected header empty (8.8)
; pq: revocation as COSE_Sign with two signatures (Ed25519, ML-DSA-65)

ticket-payload = [peer-id, [0*16 multiaddr], ? static-ek: kem-ek]   ; text: "alg1" ‖ base32(cbor), deterministic, without static-ek ≤ 1 KB (2)
invite-payload = [[peer-id, [0*16 multiaddr]], code: bstr .size 16, expires: uint, flags: uint, ? net: tstr .size (1..256)]
                 ; text: "ali1" ‖ base32(cbor), deterministic, ≤ 1 KB, generated ≤ 300 characters; expires, flags ≤ 2^53−1 (2)

token-result = [token: bstr, ? seal: bstr .size 3309, ? root-pq-key: bstr .size 1952]   ; $token
invite-args   = [code: bstr .size 16, ? back: [root-id, token-result]]   ; $invite (7.1), since 0.84; back since 0.85
invite-result = [root-id, token-result, ? devices: [+ peer-id]]   ; $invite; devices since 0.94
invite-renew-args   = [? token-ref]                           ; node.invite.renew (2), since 0.86
invite-renew-result = [root-id, token-result, ? devices: [+ peer-id]]   ; devices since 0.94
device-args   = [peer-id]          ; node.devices.revoke (75) → uint, .lost (76) and node.invite.gone (77) → null, since 0.94

; audit log (9.3, 14.3); files in audit/ as a CBOR sequence (11.4)
audit-entry = [time-ms: uint, kind: "forbidden" / "token" / "conn" / "rejected" / "invite" / "dropped",
               peer: bstr .size 16 / null, ip: tstr / null, detail: tstr]

; admin API, read-only part (11.1)
admin-status = {"version": tstr, "profile": "pq" / "classic", "metadata-level": 0..2,
                "peer-id": bstr, "uptime-s": uint, "connections": uint,
                ? "reach": "public" / "private" / "unknown",   ; 13.2, since 0.72
                ? "addresses": [* tstr],       ; addresses of the node's own record in text form
                ? "relays": [* {"address": tstr, "reserved": bool}],  ; 13.3, only with "use", since 0.74
                ? "groups": [* tstr],          ; groups of the node's own tokens (11.1), since 0.95
                ? "keep": [* {"peer": tstr, "state": peer-state, ? "retryInS": uint}]}  ; 13.1, only with connect.keep, since 0.102
                                               ; retryInS only in state "backoff"
peer-state   = "idle" / "connecting" / "direct" / "relayed" / "punching" / "backoff" / "closing"   ; 13.1
peer-info    = {"peer-id": bstr, "address": tstr, "since": uint, "direction": "in" / "out",
                "open-calls": uint, ? "end": uint,     ; times in ms; "end" only with live
                "via": "direct" / "relay", "keep": bool}  ; 13.1, here since 0.102; keep: permanent peer

; admin API, writing part (11.1)
group       = [name: tstr, methods: [* tstr], prefixes: [* tstr]]
root-scope  = {"prefixes": [* tstr], "groups": [* tstr]}  ; 8.12, since 0.96 (0.82–0.95: {"id", "groups"})
root-info   = {"id": root-id, ? "scope": root-scope}    ; admin.roots.info
node-config = {"profile": "pq" / "classic", "mode": "closed" / "open", "listen": [* tstr],
               "announce": [0*16 tstr] / null, "local": tstr / false / null,
               "roots": [* (tstr / {"id": tstr, "scope": root-scope})],  ; object since 0.96
               "access": tstr / null, "limits": {* tstr => uint},
               "metadata": 0..2, "adminRemote": bool,
               ? "trustGroupsFrom": [* tstr] / null,      ; since 0.95
               "mdns": {"answer": bool, "ask": bool},     ; since 0.100
               "connect": {"pkarr": bool, "lookup": bool, "punch": bool, "keep": [0*16 tstr]} / false,
                                                          ; since 0.100, keep and false since 0.102
               "pkarr": [0*8 tstr], "load": bool, "hw": hw / null,
               "nat": {"observe": bool, "dialback": bool, "punch": bool},
               "portMapping": bool, "relay": {"serve": bool, "use": [0*4 tstr]},   ; these three here since 0.111
               "ws": {"origins": [* tstr], "trustedProxies": [* tstr],
                      "tls": {"cert": tstr, "key": tstr} / null},
               "proxy": tstr / false / null,
               "invite": {"groups": [1*16 tstr], "confirm": bool} / null}     ; values as in 11.4
; invitations at the inviter (2, 11.1, 11.4), since 0.83
invite-record = [code-hash: bstr .size 32, groups: [1*4 tstr], uses: uint, expires: uint,
                 valid-s: uint, flags: uint, anywhere: bool, created: uint,
                 label: tstr / null, net: tstr / null, [* invite-redemption]]
                ; file invites/<id>, deterministic; times in Unix seconds
invite-redemption = [peer: peer-id, time: uint, sas: uint, until: uint,
                     [* [token-bytes: bstr, ? seal: bstr]]]   ; filled from redemption on
invite-create = {"groups": [1*4 tstr], ? "uses": 1..100, ? "expiresS": 60..2592000,
                 ? "validS": 3600..7776000, ? "confirm": bool, ? "mutual": bool,
                 ? "device": bool, ? "net": bool, ? "anywhere": bool,
                 ? "label": tstr .size (0..64)}
invite-info = {"id": tstr, "groups": [* tstr], "uses": uint, "expires": uint,
               "valid-s": uint, "flags": uint, "anywhere": bool, "label": tstr / null,
               "created": uint, "redeemed": [* {"peer": peer-id, "time": uint,
               "until": uint, "sas": tstr}]}
invites-accept-result = {"peer": peer-id, "root": root-id, "ref": bstr .size 16,   ; since 0.84
                         "sas": tstr, "back": bool, "device": bool}                  ; since 0.85, device since 0.94
; own devices (2, 11.4), since 0.94: file invites/devices, deterministic
invite-devices = [[* [peer-id, root-id, lost: bool, [* [op: 0..1, peer-id]]]],   ; op 0 revocation, 1 lost
                  [* [contact: peer-id, lost: peer-id]]]                          ; still to be delivered
invite-device-info = {"peer": peer-id, "root": root-id, "lost": bool, "waiting": uint}
invites-lost-result = {"revoked": uint, "waiting": uint}
invite-pending = {"id": tstr, "peer": peer-id, "label": tstr / null, "groups": [* tstr],
                  "sas": tstr, "since": uint, ? "end": uint}   ; since 0.85; ms; "end" only with live

; access and erasure (14.4)
privacy-export = {"peer-id": bstr, "tokens": [* token-bundle], "log": [* audit-entry],
                  "connections": [* peer-info], "keys": [* bstr],
                  "invites": [* {"id": tstr, "label": tstr / null, "time": uint,
                                 "until": uint, "sas": tstr}]}     ; "invites" since 0.84
token-bundle   = [token-bytes: bstr, ? seal: bstr, ? root-pq-key: bstr]   ; like $token
privacy-delete = {"deleted": {"tokens": uint, "keys": uint, "invites": uint},   ; "invites" since 0.84
                  "retained": {"log": uint, "log-until": uint / null, "revocations": uint,
                               "connections": uint}}

; protocol methods (section 7.1)
goaway-args    = [? reason: uint]          ; $goaway (6.6), NOTIFY to 2^20; 0 end, 1 idle, 2 duplicate,
                                           ; 3 limit, 4 direct; missing or unknown as 0; since 0.111
describe-result = {* tstr => description}
description    = {? "desc" => tstr, ? "usage" => tstr, ? "args" => schema,
                   ? "item" => schema, ? "input" => schema, ? "result" => schema,
                   ? "idempotent" => bool,
                   ? "needs" => needs,
                   ? "timeoutS" => 0..86400}
needs       = {? "must" => requirement, ? "should" => requirement, ? "important" => [* resource]}
            / {? "cpu" => 0..100, ? "ram" => uint, ? "net" => uint}      ; form from 0.8 = "should"
requirement = {? "cpu" => {? "cores" => uint, ? "score" => uint, ? "free" => 0..100},
               ? "ram" => uint,
               ? "gpu" => {? "vram" => uint, ? "score" => uint, ? "api" => [* tstr], ? "free" => 0..100},
               ? "net" => {? "up" => uint, ? "down" => uint},
               ? "groups" => [+ tstr] / [+ [+ tstr]]}       ; 13.5, since 0.95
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

; connections (section 13)
hold-args      = []                                 ; node.conn.hold (13.1), no items, result null
relay-request  = [conn-id: uint, from: peer-id]      ; item of relay.reserve
punch-args     = [[* multiaddr]]                    ; nat.punch, result has the same structure
load           = {"cpu" => 0..100, "ram" => uint, "net" => uint, "open" => uint, "max" => uint,
                  ? "gpu" => 0..100, ? "vram" => uint, ? "hw" => hw}
hw             = {? "cpu" => {"cores" => uint, "score" => uint}, ? "ram" => uint,
                  ? "gpu" => [* {"vram" => uint, "score" => uint, "api" => [* tstr]}],
                  ? "net" => {"up" => uint, "down" => uint}}
; relay address: <multiaddr of the relay>/alg-relay/<peer-id of the relay>, code 0x300003

; workflows (section 12, optional)
flow = {"name" => tstr, "kind" => 0..3, ? "desc" => tstr,
        "args" => schema, "result" => schema, ? "item" => schema, ? "input" => schema,
        "steps" => {+ tstr => step}, "result-expr" => tstr, ? "layout" => any}
step = {"call" => [[+ peer-id], tstr], "args" => tstr, ? "if" => tstr, ? "each" => tstr,
        ? "out" => bool, ? "timeout-ms" => uint, ? "retry" => 0..5, ? "fallback" => tstr}
present-args    = [[* token-ref]]
```

## Appendix D: Changes

### 0.110 → 0.111 (connection manager in the specification, PLANUNG 4f.9)

Describes what the code in TS, Go and Rust has done since steps 4f.1 to 4f.7:

- **6.4, 6.6, 7.1, Appendix C**: `$goaway` (ID 2^20, `NOTIFY` with reason 0–4) and error code
  `421`: A side announces that it accepts no more calls; running ones end normally, new ones
  get `421`. Closing gracefully and stopping the node begin with it.
- **5, 9.2**: The idle timeout sends `$goaway` with reason 1; an open `node.conn.hold` counts
  as an open call. `ERROR 421` in response to `$ping` is a sign of life too.
- **5.2**: Direct connections take precedence over those via a relay, those over the network
  over local ones; the local transport is outside the rule. Winding down with `$goaway`:
  closed immediately once both sides have sent it, otherwise after 2 s of silence.
  Previously a connection being wound down had to continue to serve incoming calls; after
  the side's own `$goaway` they now get `421`.
- **2**: The sources of discovery are no longer an order; asking sparingly via mDNS.
- **13.1**: Functions of the libraries, course, sources, race with classes, sharing the
  connection to the relay, first message `$manifest`, states. `nodeCall` retries exactly
  once and only after `421`; previously the manager was also allowed to retry idempotent
  calls.
- **9.2**: `dials` and `dialsPerIp` more precise: Both also apply with `"connect": false`
  (in the code `dials` did not do so until now); dialing a relay takes no slot of its own.
- **13.3, 13.4**: The connection of the reservation comes from the manager; the manager
  triggers hole punching, an application can still do it itself. TS, too, now offers
  `node.nat.punch` only with a TCP address to listen on, as 13.4 requires.
- **13.5**: `closeBalancer` closes gracefully; `421` is always retried elsewhere and does not
  count as an error. If the test call ends without saying anything about the provider, the
  next call is the test call (in the code the provider previously stayed paused forever).
- **11.4, Appendix C**: `admin.config.get` now also names `nat`, `portMapping` and `relay`,
  as 11.4 already required; `node-config` complete.
- **13.2**: Earlier name of the methods corrected (`nat.*`, `relay.*`).
- **1, 8.11, 13.3, A.5**: The codes `0x300001` to `0x300003` from the private-use area apply
  permanently; a registration is no longer planned.
- **2, 9.6**: Clarified that address records and pkarr entries are signed with Ed25519 only,
  also in profile `pq`, and why.
- **1, 4.1**: Why the text form of the peer ID has no checksum; if the fetched key does not match
  the peer ID, this is an error of its own for the application.
- `vectors/config.json` now has 164 cases (new: edges of `mdns`, `connect` and the limits),
  `vectors/balance.json` 7 sequences for failures and 40 answers on retrying (`421`).

### 0.109 → 0.110 (creating projects, PLANUNG PN1)

- **11.4**: If the seed file is missing, the node creates it itself at start and reports
  `newKey` (`LoadedNode` and `RunningNode` in TS, Go and Rust, one test per language).
  Previously that was an error.
- **11**: `newKey` in the start line of the engines; `alligator new project|network|service`
  and `alligator dev`.

### 0.108 → 0.109 (network change, PLANUNG 4f.7)

- **13.1**: Network change: read the interfaces every 30 s without network traffic; a change
  (a different set, confirmed at the next reading, or all direct connections lost within
  5 s) brings a new record with a higher `seq`, a new check of the reachability, pkarr,
  reservations and permanent peers again at once, and resets all waiting times. Hold-off
  period against flapping 60 s to 30 min.
- **13.1**: A network change lifts the waiting time for a peer. **13.2**: After a network
  change the node checks its reachability immediately. **11.4** (`mdns.ask`): After a network
  change mDNS immediately searches again for peers without an answer.

### 0.107 → 0.108 (direct instead of relay, PLANUNG 4f.6)

- **2, 13.1**: If a path via a relay wins, direct attempts that have already started keep
  running until their handshake deadline; a late success is preferred, the connection via
  the relay ends with `$goaway` (reason 4).
- **13.1, 13.4**: The manager starts hole punching on its own if the preferred connection
  runs via a relay and the node is its initiator. After a failure a pause of 30 min, doubled
  up to 24 h; permanent peers then try again on their own; a network change and success
  reset it.
- **11.4**: `connect.punch` (default `true`; takes effect only with
  `"nat": {"punch": true}`). `vectors/config.json` now has 152 cases.

### 0.106 → 0.107 (invitations in the command, PLANUNG BA8)

- **2**: The addresses of a new invitation contain, after those of the record, the bound
  listen addresses except `0.0.0.0` and `::`, without duplicates; a node on 127.0.0.1 or in
  the LAN no longer needs `announce` for this. The same in TS, Go and Rust
  (`listenMultiaddrs` / `ListenMultiaddrs` / `listen_multiaddrs`, one test per language).
- **11.1**: `admin.config.set` takes `invite` (map); as with `limits`, only the specified
  keys change. Schema in `vectors/schema.json` and all three languages.
- **11**: `node call … --peer … --as <node.json>` calls with the identity and the held
  tokens of this node.

### 0.105 → 0.106 (engines and cancelling in the command, PLANUNG BA5, BA6, BA9)

- **11**: `alligator run` passes on all lines of the engine except the start line, including
  `console.log` from modules; without a start line after 15 s a note; startup text according
  to origin (built-in node, modules, program); Ctrl+C reports "node stopped", a second Ctrl+C
  ends the engine immediately.
- **11**: Ctrl+C during `node call` sends CANCEL (499) and ends in an orderly way; a second
  one ends immediately.

### 0.104 → 0.105 (load report without its own queries, PLANUNG BA7)

- **13.5**: `open` in `node.load.get` and `node.load.watch` now counts only running incoming
  calls of the application. Previously the asking query, every open `node.load.watch` and
  holds counted too, so that a reporting node in mode `cost` fell behind nodes without a
  report. The same in TS, Go and Rust, with one test per language. The formula stays:
  Without a report, `cpu = 50` still applies; a reporting node with at least 50 % free CPU
  and no open calls is thus level or ahead.

### 0.103 → 0.104 (targets, messages and output of the command, PLANUNG BA2–BA4)

- **11**: Without a target, `alligator node …` takes the remembered one, otherwise the
  `node.json` in the working folder; `--node` also as a folder. A ticket replaces peer ID and
  address (`--peer alg1…`, `node connect <ticket>`, `token issue <ticket>`), the profile
  follows from the peer ID. `alligator --version`.
- **11**: "No node running" instead of a handshake error if nobody is listening at the
  address (Rust: new variant `TransportError::Unreachable` for a missing pipe or socket and
  refused TCP); explanations of the codes 403, 404, 429, 499, 502, 503, 504; a pointer to
  `--file` when the root file is missing; addresses converted by Git Bash are rejected with a
  note.
- **11**: Readable times and addresses, `node methods --own`, protocol methods by name in
  `node call`, aligned table of `--candidates` with shortened peer IDs.
- **7.2, Appendix C**: The descriptions of `node.conn.hold`, `node.invite.renew`,
  `node.devices.revoke`, `node.devices.lost` and `node.invite.gone` without numbers from
  PLANUNG, the same in TS, Go and Rust (one test per language via `$describe`).

### 0.102 → 0.103 (npm package with JavaScript, PLANUNG BA1)

- **A.1**: The npm package `alligator` ships JavaScript with `.d.ts` from `dist/`
  (`npm run build` with `tsc`; `npm pack` and `npm publish` build by themselves via
  `prepack`). `exports` points with `alligator`, `alligator/browser` and
  `alligator/bin/node` to these files, `files` takes only them, the README and the licenses.
  Reason: Node.js does not remove types in files under `node_modules`
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`); installed from the registry, the package
  did not work until now. Development, tests and examples remain without a build step.

### 0.101 → 0.102 (permanent peers, PLANUNG 4f.5)

- **13.1**: The manager establishes permanent peers from `connect.keep` at start, keeps them
  and re-establishes them on its own after a loss (1 s ±20 %, after `$goaway` at once, after
  a failure or `$goaway` because of a limit after the waiting time). New method
  `node.conn.hold` (ID 82, kind 2, without a right): keeps the connection open without
  bytes, ends with `$goaway`. `"connect": false` switches the search off. Reservations at
  relays take their connection from the manager.
- **5**: An open `node.conn.hold` triggers no `$ping`.
- **9.2, 11.4**: New limit `limits.holds` (256, 0–65 536). `connect` has `keep`
  (at most 16 peer IDs or tickets, no peer ID twice, not the own one);
  `"connect": false` stays `false` in the checked configuration (previously the object with
  both parts off). `vectors/config.json` now has 150 cases.
- **11.1, Appendix C**: `admin.status` with `keep` (peer, state, `retryInS`), only with
  `connect.keep`; `peer-info` with `via` and `keep`.

### 0.100 → 0.101 (waiting time and limits of the connection manager, PLANUNG 4f.4)

- **13.1**: During the waiting time after a failed setup, the error `backoff` with the
  remaining time comes at once, without network traffic. New hints lift it: a new address
  of the application or a record with a higher `seq`.
- **9.2, 11.4**: New limits `limits.dials` (8, 1–256), `limits.dialsPerIp` (10,
  1–1000) and `limits.keyFetchesPerIp` (10, 1–10 000); `vectors/config.json` now has 141
  cases. Own connections count for `connections` and `connectionsPerPeer`; once one is
  reached, the node does not dial (error `limit`). The limit on fetching static keys per IP
  (10 per minute) is now implemented (PLANUNG Q9).
- **9.3**: Entry `rejected` with `keyFetch` when fetching static keys exceeds the limit per
  IP.

### 0.99 → 0.100 (finding addresses, PLANUNG 4f.3)

- **11.4, 14.2**: `mdns` is an object `{"answer", "ask"}` (still also `true`/`false`) and
  **off by default** (previously `true`; the user's decision on VM22, in 14.2 among the
  defaults). `ask` with metadata level 2 is an error `conflict`. New key `connect` with
  `pkarr` and `lookup` (both on by default). `admin.config.get` shows both as an object;
  `vectors/config.json` now has 138 cases.
- **8.3, 7.1**: Contradiction fixed: 7.1 requires the right `$lookup` for records of
  others, but 8.3 allowed no `$` in names, and method names with `$` yielded no facts
  (8.5). So nobody ever got records of others over the network. Now `$lookup` is the only
  name with `$` allowed in `right` and in attenuations.
- When dialing: connections over the local transport (11.1) are outside the rule from 5.2.
  The node does not close any because a network connection of the same identity is added,
  and prefers a network connection as long as there is one (PLANUNG 4f.3, finding 4 from
  4c.8). The text in 5.2 follows with 4f.9.

### 0.98 → 0.99 (reloading certificates by content, PLANUNG ZBB6; name of the command crate, PUB1)

- **3.1**: The certificate and key of a WebSocket server with TLS count as changed
  when their content has changed, not their modification time. Copies keep the time
  of their source (`cp -p`, `rsync -t`, copying on Windows), and the time has coarse
  steps; a new pair with an old time was previously never loaded. Before every handshake,
  all three implementations compare the content of both files with the content last
  read; a pair that does not load is only tried again after the next change.
- Only a name, no protocol: the command's crate is called `alligator-is-cli` (previously
  `alligator-cli`) so that both crates begin with `alligator-is`. The program is still called
  `alligator`; it is installed with `cargo install alligator-is-cli`.

### 0.97 → 0.98 (package names for publishing, PLANUNG PUB1)

- Only names, no protocol: the Go module is called `alligator.is/go` (the package still
  `alligator`), the npm package `alligator` (previously `@alligator/core`, the Node.js engine
  `alligator/bin/node`), the Rust crate `alligator-is` (in code still `alligator`, because
  `alligator` is already taken on crates.io); the command remains the crate `alligator-cli`
  with the program `alligator`. Earlier entries use the old names.
- Versions: the npm package and crates start at 2.0.0 (npm already has 1.x versions
  of the predecessor), until then `2.0.0-alpha.0`; the Go module stays at v0 (from v2 on the
  path would need `/v2`).
- License files also in `js/`, `rust/` and `cli/` (npm and crates.io only pack the
  package folder).

### 0.96 → 0.97 (tokens per peer, PLANUNG EL26)

- **8.7**: Selection of the node's own tokens per peer for HELLO_I, HELLO_R, `$token` and
  `$present`: first those bound to it (`held/<ref>.from`), then the unbound ones, never
  those only of other nodes, at most 8; to the relay the selection for the relay.
- **11.1**: `admin.tokens.put` presents a new token only on connections to whose
  selection it belongs.
- **A.5**: Verification "tokens per peer".

### 0.95 → 0.96 (scope per root, unified with the scoped roots from 4c.2)

- **8.12** (new): Scope per root made of method prefixes and groups. `prefixes` limit only
  the direct rights, the scope's groups grant their rights from
  `access.datalog` for every method except `admin.*`; decision in code, groups as
  constants in the policies, never takeover methods, `admin.*` only with a prefix that
  begins with `admin.`; admission unchanged, effective immediately, local only (PLANUNG
  BR1–BR12, ZB1).
- **8.5**: The scoped roots from 0.82 (`{"id", "groups"}`, facts `allowed_group`)
  are dropped: a token could bring `allowed_group` along itself. The invitation root and
  the roots of own devices now have `{"prefixes": [], "groups": invite.groups}`
  (2, 8.12).
- **8.1, 8.4, 8.10**: References to 8.12. **13.5**: Groups only within the scope; roots with
  a scope do not count for the "multiple roots" notice.
- **11.1**: `admin.roots.info` (83) and `admin.roots.scope` (84); `admin.roots.add` with
  an optional scope for a new root instead of `groups`; `admin.roots.ls` again only
  root IDs; takeover protection for roots with a scope.
- **11.4**: `roots` with objects `{"id", "scope"}` and their errors; the form from 0.82
  is an error.
- **Appendix B, C**: `authorizer.json` (runs with `scopes` and step `scope`, the token
  with `allowed_group` reaches nothing), `config.json`, `schema.json`; `root-scope`,
  `root-info`, `node-config.roots`.
- **A.5**: Verification "scope per root".

### 0.94 → 0.95 (groups and zones, step 4e.6)

- **13.5**: `groups` in the needs (simple and AND form), proof only from tokens of a
  root of the caller, cache 60 s, `trustGroupsFrom`, default `must` of the
  distributor, no fallback, reason `groups`, command (`--group`, `--root`,
  `--trust-groups-from`) and app (zones).
- **7.1, 8.4**: Groups also as proof towards the caller; one name, one
  meaning in the network.
- **8.7**: Both sides present their tokens, the responder in HELLO_R.
- **11.1**: `admin.status.groups`; `admin.config.set` with `trustGroupsFrom`; new token
  after `admin.tokens.put` with `$present` on open connections.
- **11.4**: `trustGroupsFrom`. **14.2**: Groups only live.
- **Appendix C**: `requirement.groups`, `admin-status.groups`, `node-config.trustGroupsFrom`.
- **A.5**: Verification 4e.6.

### 0.93 → 0.94 (phase 4c, step 4c.6b)

- **2**: Own devices: bit `device` with exchange of the roots, `devices` in the
  results, renewal at another device, joint revocation, "device lost"
  (PLANUNG EL23–EL25, IG1–IG13).
- **7.1**: `node.devices.revoke`, `.lost` and `node.invite.gone` (IDs 75–77) under the
  node's prefixes. **8.10**: own devices and inviting nodes are admitted.
  **13.2**: the three without a right of their own.
- **11.1**: `admin.invites.lost` (78) and `.devices` (79); `.accept` with `device`.
  **11.4**: `invites/devices`, lines `devices` and `lost` in `.from`.
- **Appendix B, C**: `schema.json` with the two new descriptions (27); `invite-result`
  and `invite-renew-result` with `devices`, `device-args`, `invite-devices`,
  `invite-device-info`, `invites-lost-result`.
- **A.2, A.5**: 4c.6b implemented.

### 0.92 → 0.93 (browser library, PLANUNG WS.8)

- **3.1**: On errors, browsers close with Close 1000 or without a code, because scripts
  cannot send other codes and cannot hard-close TCP; the node treats every
  Close frame as the end. Backpressure when sending specified more precisely: messages wait
  while more than 256 KB are in `bufferedAmount`, the own end follows them. Distribution with
  an import map for `@noble/*` (PLANUNG WSB23, WSB24).
- **A.1**: `npm run build:browser` produces the `.js` files.

### 0.91 → 0.92 (proxy when dialing in all three languages, PLANUNG WS.7b)

- **3.1**: Rules for the HTTP proxy when dialing: which environment variable for which
  form, form of the value, `NO_PROXY`, loopback always direct, `CONNECT` and error on
  rejection, what it applies to.

### 0.90 → 0.91 (TLS for WebSocket in all three languages, proxy verified, PLANUNG WS.7)

- **3.1**: Behind a trusted proxy, `address` in `admin.peers` is only the client's
  IP, without a port. The certificate for listening is checked for changes before every
  TLS handshake; an incompletely written pair leaves the old one in force (PLANUNG
  WSB11, WSB17).
- **A.3**: Versions of the Rust crates for TLS and for SHA-1; `rustls` with the provider
  `ring`, which `rustls` marks as deprecated (PLANUNG WSB16).

### 0.89 → 0.90 (WebSocket verified between the languages, PLANUNG WS.6)

- **11**: The engines' startup line lists in `webSockets` the URLs of the
  WebSocket listeners (`ws://host:port/pfad`), `alligator run` shows them like the
  TCP addresses (PLANUNG WSB12).

### 0.88 → 0.89 (WebSocket implemented in TS, PLANUNG WS.3)

- **3.1**: Behind a proxy from `ws.trustedProxies`, a connection counts towards the limits
  only from the header on (before that the client's IP is unknown); after a rejected
  request the server SHOULD keep reading for up to 1 s before it closes (PLANUNG WSB7, WSB8).

### 0.87 → 0.88 (WebSocket: addresses and configuration implemented, PLANUNG WS.2)

- **11.4**: `ws.origins`, `ws.trustedProxies` and `proxy` more precise: host as in 2, port
  1–65535 and prefix length without a leading zero, entries compared as text, `proxy` without
  user and path, `ws.tls.cert`/`.key` not empty; `conflict` is reported at the `listen` entry
  with `/tls/ws` or `/wss` (PLANUNG WSB3).
- **A.5**: The vectors are there: `multiaddr.json` (new field `ws`: network and URL according
  to 3.1), `config.json` (`listen` with WebSocket, `ws`, `proxy`), `fuzz-corpus.json` (new
  target `multiaddr`, Go fuzz target `FuzzMultiaddr`); the item is done.

### 0.86 → 0.87 (WebSocket transport defined, PLANUNG WS.0)

- **2**: Multiaddr parts `tls` (`0x01c0`), `ws` (`0x01dd`), `http-path` (`0x01e1`) with
  ordering rules; `/wss` only as a shorthand in text, unknown in binary; dialable are
  `…/tcp/<port>/ws` and `…/tcp/<port>/tls/ws` with optional `http-path`, also before
  `alg-relay` (PLANUNG WS1–WS5).
- **3.1** (new): WebSocket: TLS only where needed; URL, upgrade, no extensions and no
  subprotocol, framing, masking, origin, timings, ping, closing, backpressure, proxies,
  TLS when dialing and listening, `CONNECT` proxy, browser identity without a root key
  (PLANUNG WS6–WS21, F2–F10).
- **4, 5.3, 9.2, 13.2**: Ping according to 3.1; camouflage via `/tls/ws` with a note on the
  double encryption; upgrade within the duration of the handshake; IP behind
  trusted proxies; `node.nat.observed` behind a proxy `null`.
- **11.4**: `listen` with `/ws`, `/tls/ws`, `/http-path`; new keys `ws` (`origins`,
  `trustedProxies`, `tls`) and `proxy`.
- **A.1, A.2, A.3, A.5**: Transport decided; own WebSocket subset in all three
  languages, Rust with `sha1` and `rustls` including accessories (PLANUNG F1); vectors with WS.2.

### 0.85 → 0.86 (phase 4c, step 4c.6)

- **2**: Renewal with `node.invite.renew` (ID 66) in the last third of the validity period,
  both tokens in the redemption, automatic renewal at B (PLANUNG EL17, IR1–IR6).
- **7.1**: `node.invite.renew` under the node's prefixes. **13.2**: without a right of its own
  like `node.nat.*`.
- **11.1**: `admin.tokens.remove` also deletes `.from`. **11.4**: `held/<token-ref>.from`.
- **Appendix C**: `invite-renew-args`, `invite-renew-result`. Appendix B unchanged.
- **A.2, A.5**: 4c.6 implemented.

### 0.84 → 0.85 (phase 4c, step 4c.5)

- **2**: Confirmation by a human with a comparison number on both sides and a
  counter-invitation with `back` (PLANUNG EL14, EL15, IC1–IC7).
- **7.1**: `back` is `[root-id, token-result]`; new messages (IC1, IC7).
- **11.1**: `admin.invites.pending` (71) and `.confirm` (72); `.accept` with `back-groups`,
  result with `sas` and `back` (EL21, IC3, IC5, IC6).
- **Appendix B, C**: `schema.json` extended; `invite-args`, `invites-accept-result`,
  `invite-pending`.
- **A.2, A.5**: 4c.5 implemented.

### 0.83 → 0.84 (phase 4c, step 4c.4)

- **2**: Redemption at A, acceptance at B with its own check of the token, revocation of a
  redemption (PLANUNG EL9–EL12, EL16, EL18, IE1–IE10).
- **7, 7.1**: `$invite` with ID 7; IDs 2^20 to 2^21 − 1 belong to the protocol (EL22, IE13).
- **8.10**: `$invite` before admission; the deadline is suspended during redemption (EL12, IE6).
- **9.2**: Throttles for `$invite` (EL11, IE2). **9.3**: Audit `invite` is written.
- **11.1**: `admin.tokens.put` with `root-id`, `admin.invites.revoke` (70) and `.accept`
  (73) (EL21, IE9–IE11). **11.4**: `held/<token-ref>.root`.
- **14.4**: Redemptions in access and erasure (EL19, IE12).
- **Appendix B, C**: `manifest.json` and `schema.json` extended; `invite-args`,
  `invite-result`, `invites-accept-result`, `privacy-export` and `privacy-delete` with
  `invites`.
- **A.2, A.5**: 4c.4 implemented.

### 0.82 → 0.83 (phase 4c, step 4c.3)

- **2**: Invitations at the inviter: invitation root in `invites/root.seed` with scope
  `invite.groups`, creation, record without the code, content of the token, revocation by the
  invitation root (PLANUNG EL2, EL4, EL5, EL13, EL18, IA1–IA9).
- **9.3**: Audit kind `invite`.
- **11.1**: `admin.invites.ls`, `.create`, `.remove`, `.root` (IDs 67, 68, 69, 74).
- **11.4**: Key `invite`; folder `invites/`; startup loads the invitation root before
  `revocations/`.
- **Appendix B, C**: `invite.json` (`records`, `invalid_records`), `config.json`,
  `schema.json`, `audit.json` extended; `invite-record`, `invite-redemption`,
  `invite-create`, `invite-info`, `node-config` with `invite`, `audit-entry` with `invite`.
- **A.2, A.5**: 4c.3 implemented.

### 0.81 → 0.82 (phase 4c, step 4c.2)

- **8.5**: Roots with a scope: for their tokens only the group policies with
  `allowed_group`, no `right`/`right_prefix`, never `admin.*` (PLANUNG EL3, RB1–RB4).
- **11.1**: `admin.roots.add` with a third argument `groups`, `root-pq-key` may be
  `null`; `admin.roots.ls` returns `root-scope` for roots with a scope.
- **11.4**: Entries in `roots` may be objects `{"id", "groups"}`, with error paths.
- **Appendix B, C**: `authorizer.json`, `config.json`, `schema.json` extended; `root-scope`,
  `node-config` with objects in `roots`.
- **A.2, A.5**: 4c.2 implemented.

### 0.80 → 0.81 (phase 4c, step 4c.1)

- **2**: Invitation `ali1…`: format, strict form, at most 300 characters when generated,
  selection of addresses, link, `code-hash`, `id` and comparison number (PLANUNG EL5–EL8,
  EL14, IV1–IV5).
- **Appendix B, C**: `vectors/invite.json`, `invite-payload`.
- **A.2, A.5**: 4c.1 implemented.

### 0.79 → 0.80 (phase 4b, step 4b.7)

- **A.2, A.5**: 4b.7 implemented, phase 4b accepted: bytes and time until the connection via
  the relay and until the direct one in all 14 scenarios with hole punching (PLANUNG AM1–AM6);
  driver `nattest` with `measure`, counters with `iptables` in A's namespace.

### 0.78 → 0.79 (phase 4b, step 4b.6c)

- **11.4, 13.4**: `/ip6/::/…` listens only over IPv6, `/ip4/0.0.0.0/…` only over IPv4, in
  all three languages and also without hole punching; both families with two entries
  (PLANUNG J1).
- **13.2**: Candidates only with ports of the same family (J6); per candidate only helpers that
  see the node from its IP, at least 2, otherwise unverified; `private` only with
  at least one verified candidate (J5). Port mapping only IPv4, no automatic
  pinhole for IPv6 (J4).
- **13.4**: IPv6 behind a router firewall without NAT: candidates, privacy addresses,
  mixed families (J2, J3, J7).
- **A.2, A.5**: 4b.6c implemented; Docker environment with IPv6. Open finding on B7 and 8.10:
  a dialer that stays silent after the handshake is disconnected after 10 s (A.5).

### 0.77 → 0.78 (phase 4b, step 4b.6d)

- **11.4, 13.2, 13.4**: `nat` also individually: `{"observe", "dialback", "punch"}`, missing
  entries `true`; `true`/`false` switch everything (PLANUNG Y1–Y5). Without `punch` no hole
  punching and no shared port.
- **A.2, A.5**: 4b.6d implemented; 4 new config vectors.

### 0.76 → 0.77 (phase 4b, step 4b.6b)

- **13.4**: Pure dial mode for implementations without a shared port (TS): own port
  X without a listener, public address via a probe from X, candidates first with X,
  retry after RST, one after the other on Windows (PLANUNG X1–X7); `nodeHolePunch`.
- **A.2, A.5**: 4b.6b implemented; verification in Docker with TS on both sides.

### 0.75 → 0.76 (phase 4b, step 4b.6)

- **8.10**: Own outgoing connections are not closed after the deadline; the
  peer that is not admitted gets `403`.
- **11.4**: `portMapping`.
- **13.2**: Port mapping via UPnP-IGD with duration, renewal and deletion (PLANUNG D7).
- **13.4**: B queries its public IP before answering (D5); `node.nat.sync` without a right
  also as `NOTIFY`; listening on `0.0.0.0` only over IPv4; dialing with own identity
  (`node_dial`, `NodeDial`, `nodeDial`); TS later with a pure dial mode (4b.6b).
- **A.2, A.3, A.5**: 4b.6 implemented; libraries; verification in Docker with real NAT.

### 0.74 → 0.75 (phase 4b, step 4b.5)

- **13.4**: Hole punching more precise: IDs, roles, who wins, rules for candidates,
  limits, only via a relay, triggering, Windows (PLANUNG P1–P9).
- **A.2, A.5**: 4b.5 implemented (Go, Rust; TS without); verification.

### 0.73 → 0.74 (phase 4b, step 4b.4)

- **2**: Relay addresses are dialable, after all direct ones.
- **13.3**: Confirmation as the first item of `node.relay.reserve`; "using relays":
  when to reserve, renew, record, dialing (PLANUNG U1–U8).
- **11.4**: `relay.use`.
- **Appendix C**: `admin-status` with `relays`.
- **A.2, A.5**: 4b.4 implemented; verification.

### 0.72 → 0.73 (phase 4b, step 4b.3)

- **13.3**: Relay specified precisely: enabled with `"relay": {"serve": true}`, IDs 63–65,
  reservation per peer ID, error codes, forwarding, byte stream with an empty item as the
  end of one direction, inner connection without an IP (PLANUNG R1–R9).
- **11.4**: Key `relay`.
- **A.2, A.5**: 4b.3 implemented; verification.

### 0.71 → 0.72 (phase 4b, step 4b.2)

- **13.2**: Reachability specified precisely: helpers, candidates, majority, state, record
  (PLANUNG E1–E4). Dial-back: 4 per minute and caller, the same address 1 time (E6).
- **9.1, 9.2**: Limit for `node.nat.dialback` adjusted.
- **Appendix C**: `admin-status` with `reach` and `addresses`.
- **A.2, A.5**: 4b.2 implemented; port mapping comes with the test environment (4b.6, E7).

### 0.70 → 0.71 (phase 4b, step 4b.1)

- **13.2–13.4**: The methods are called `node.nat.*` and `node.relay.*` (the node's prefix,
  7.1; PLANUNG N1). `node.nat.observed` (ID 59) and `node.nat.dialback` (ID 60) defined
  precisely: form of the address, `null` over the local transport, only `ip4`/`ip6` with
  `tcp`, deadline 5 s, checks before counting.
- **9.2**: at most 4 dial-backs at the same time.
- **11.4**: Key `nat` (default `true`).
- **A.2, A.5**: 4b.1 implemented; verification.

### 0.69 → 0.70 (liveness)

- **4**: Liveness normative: keepalive on both sides, maximum duration for calls and
  NOTIFY, deadline for blocked sending only with `timeoutS` (pause allowed), `$ping` for
  open calls without room under the own calls, also before admission.
- **6.4, 7.1**: `504` and `$ping` no longer "planned".
- **7.2**: `timeoutS` in `$describe`.
- **9.2, 11.4**: Limit `handlerTimeoutS`.
- **A.2, A.5**: Liveness implemented; verification.

### 0.68 → 0.69 (graceful close)

- **6.6** new: graceful close (drain the queue, close the sending direction, wait for the
  end of the remote side, deadline); a named pipe closes completely after draining.
- **11**: `node call` closes gracefully instead of `$describe` after a notify.
- **A.5**: Verification.

### 0.67 → 0.68 (streams in the command)

- **11**: `alligator node call` by kind: notify, source, sink and duplex with `--in` and
  `--out`, also with `--balance`.
- **A.5**: Verification.

### 0.66 → 0.67 (app, step 4e.5)

- **13.5**: `onChoose`; candidates and load in the app.
- **A.5**: Verification 4e.5.

### 0.65 → 0.66 (command and interop, step 4e.4)

- **13.5**: `alligator node call --balance` and `--candidates`; `providerState`.
- **A.5**: Verification 4e.4 (interop across three languages, command).

### 0.64 → 0.65 (distributed calls, step 4e.3)

- **7.1**: A name is no proof of origin; with load balancing only admitted
  providers.
- **13.5**: Distributed calls in the libraries (functions, options, origin of
  `needs` and `idempotent`, RTT, first message, `only`); retrying with streams precisely.
- **A.5**: Verification 4e.3.

### 0.63 → 0.64 (load reports, step 4e.2)

- **7.1**: The prefixes `admin.` and `node.` belong to the node; own methods must not
  begin that way.
- **13.5**: The load reports are called `node.load.get` and `node.load.watch` (previously
  `load.get` and `load.watch`), so that `load` remains a free name for applications.
- **13.5**: IDs 57 and 58 as the default; `ram` and `net` in `load` optional; measurement,
  rounding and when `node.load.watch` sends, precisely; rights for `node.load.*` precisely;
  `open` across all connections, `max` = `limits.inboundCalls`.
- **11.4**: Keys `load` and `hw`; both in `admin.config.get`.
- **A.5**: Verification 4e.2.

### 0.62 → 0.63 (Load balancing, step 4e.1)

- **13.5**: `cpu` in `load` optional (omit without a measurement); `hw` applies to the
  connection; unknown values defined precisely (equipment including `net.down` not
  met, free values met, RAM and network without a report 0.5); tiers 0–2 with a separate
  tier for providers at their limit; drawing defined precisely; moving average with
  weight 0.2; round robin over the best tier; fixed by key with BLAKE2s-256; procedure
  after failures and `429` (5 s); keys of later versions (not met under `must`,
  skipped under `should`). New vectors `vectors/balance.json`.
- **A.5**: check 4e.1.

### 0.61 → 0.62 (Schemas for forms, step 5.7)

- **7.2**: type `union` (one of several shapes, `elems`) and `media` for `bytes`
  (formats as media types; a hint for tools, the node does not check the content).
  Well-formedness and validation for these; `vectors/schema.json` extended.
- **11**: forms with entries, optional fields and shapes, also for `input`;
  secrets masked, IDs on request. In the center, the app shows what belongs to the
  workspace, and on the overview cards per node with live values.
- **13.5, 14.2**: load reports (`load.*`) off by default, only at the node's explicit
  request (key `load`, planned); the caller uses the values only for the selection
  and does not store them.
- **A.5**: check.

### 0.60 → 0.61 (Desktop app, step 5.7)

- **11**: tools offer forms generated from the argument schema; files go over streams
  in chunks of up to 60 KB, individual bytes values of up to 60 KB also from or into files.
- **A.5**: check 5.7.

### 0.59 → 0.60 (Acceptance of phase 5, step 5.6)

- **11**: tools report a connection that the node closes after the handshake as
  "not admitted" (“nicht zugelassen”) with causes; they show their own peer ID in both
  profiles.
- **A.5**: acceptance in the app in both profiles.

### 0.58 → 0.59 (Distribution, step 5.5)

- **11.5** new: signed updates of the app (manifest signed like a revocation,
  `external_aad = "alligator/2 update"`), start at login, start nodes with the app,
  child processes end with `alligator run` and the app.
- **11**: command `alligator release sign|show|trust`.
- **Appendix C**: `update-payload`.
- **A.3**: NSIS via the Tauri bundler; updater, autostart and job object without new packages.
- **A.5**: step 5.5 verified.

### 0.57 → 0.58 (Desktop app, step 5.4: starting nodes)

- **11**: the app starts nodes like `alligator run`, creates new ones and edits `node.json`;
  started nodes keep running when the window is closed (icon in the notification area).
- **11.4**: JSON Schema of `node.json` from the Rust library, informative.
- **A.3**: Tauri with feature `tray-icon`.
- **A.5**: step 5.4 verified.

### 0.56 → 0.57 (Desktop app, step 5.3: signing)

- **11.4**: `admin.roots.add` with `root-pq-key` for a known root without a key adopts
  it immediately (previously only after a restart).
- **11**: tickets from `node.json` leave out listen addresses with port 0; the app signs.
- **11.3**: rule for tools that hold an unlocked root in memory.
- **A.3**: Monaco 0.58.0 without a React wrapper, `dompurify` 3.5.2 via `overrides`.
- **A.5**: step 5.3 verified.

### 0.55 → 0.56 (Desktop app, step 5.2)

- No change to the protocol. **A.5**: live views and administration in the app verified.

### 0.54 → 0.55 (Desktop app, step 5.1; load balancing keys in English)

- **13.5**: all load balancing keys are in English like the other protocol attributes:
  `needs` with `must`/`should`/`important`, `requirement` with `cores`,
  `score`, `free`, `net` with `up`/`down`; formula with `cost` and `power`. Nothing
  changes on the wire, because there was no code for this yet.
- **11**: `alligator ui` starts the desktop app.
- **A.5**: step 5.1 verified.

### 0.53 → 0.54 (Folders reorganized)

- No change to the protocol. The repository no longer has a `core/` folder: `spec/`
  (this file, `PLANUNG.md`, `uebersicht.html`, `vectors/`), `js/`, `go/`, `rust/`,
  `cli/` (command `alligator`), `interop/`, `examples/`. Paths such as `vectors/…` in this
  specification are relative to `spec/`.
- **A.5**: all tests and the full interop verified after the restructuring.

### 0.52 → 0.53 (Command `alligator` in Rust, desktop app with Tauri)

- **11, A.1, A.2**: `alligator` is a Rust program and replaces the TS version;
  `alligator run` with `--engine rust|node|go` and `--program`; every engine reports
  with one JSON line.
- **A.2, A.3**: desktop app as a Tauri app with React (phase 5), graph editor React Flow;
  WebSocket only for pure browser apps, WebTransport later with QUIC.
- **A.3**: Rust `argon2` for the root file; QR code and hidden input without a further
  crate.
- **A.5**: Rust version verified against the TS version and all three nodes.

### 0.51 → 0.52 (Command `alligator`)

- **11, 14, A.2**: the tool is called `alligator` (previously `alligator-admin`); new:
  `alligator run [node.json] [--module datei.ts]…` starts a node.
- **A.2**: sentence about the order (command, liveness, connection manager) cleaned up.
- **A.5**: `alligator run` verified.

### 0.50 → 0.51 (Checking outputs, load balancing only on request)

- **9.3**: checking outputs implemented: the callee SHOULD check the result and items against
  `result`/`item` (violation → `ERROR 500` without text, location to `onHandlerError`);
  the caller MAY check with `validate` (`$describe` per connection, cancellation with 499).
  New vectors `vectors/output.json`.
- **13.5**: load balancing only on request; the direct call to a peer ID is the
  normal case; both work for the same method, the caller decides per call.
  CDDL name `load` instead of `last`.
- **4, 6.4, 7.1, A.2**: liveness planned in three levels (keepalive per transport,
  deadlines per call with `ERROR 504`, `$ping` with ID 6 only while calls are open).
- **A.5**: output checking verified in all three languages; `runNode` in TS.

### 0.49 → 0.50 (Admin in German and English, command `alligator` planned)

- **11**: `alligator-admin` produces output in German or English (system language, `--lang`);
  `token revoke --until`; `node methods` lists functions and streams.
- **8.8**: the field of the revocations is `until` in the code too (bytes unchanged).
- **A.2**: a shared command `alligator` (`run` and administration) and the checking of
  outputs against `result`/`item` (9.3) planned before phase 4b.
- **A.5**: admin catalog verified.

### 0.48 → 0.49 (Alligator v2, English attributes)

- **Name**: "Alligator Wire v2" is now called **Alligator v2**; folder `alligator/core/`,
  Go module `alligator`, Rust crate `alligator`, JS package `@alligator/core`.
- **Protocol strings**: `"alligator-wire/2 …"` becomes `"alligator/2 …"` (Prologue 4, `net` 2,
  `addr` 2, `revoke` 8.8, `seal` 8.11, `mldsa` 8.11, `mlkem` 1, `pq` 4.1); the local
  default address on Windows is `\\.\pipe\alligator-<peer-id>`. Not compatible with 0.48.
- **Appendix C** in English: `admin-status` (`profile`, `metadata-level`, `uptime-s`,
  `connections`), `peer-info` (`address`, `since`, `direction` with `in`/`out`,
  `open-calls`, `end`), `group`, `privacy-export` (`connections`, `keys`), `privacy-delete`
  (`deleted`, `retained`, `log-until`, `revocations`), `token-bundle` (`seal`),
  `audit-entry` (`time-ms`, `kind`), revocation `until`, `description`, `needs` (`must`,
  `should`, `important`), `requirement` (`cores`, `score`, `free`, `net` with `up`/`down`),
  `load` (`net`, `open`), `root-file`, `relay-request` (`from`); local address `local`.
- **2**: pkarr only with self-operated relays; worldwide lookup via our own DHT
  (phase 4d).
- **A.2**: new **phase 4c, invitations** directly after phase 4b; our own DHT is now
  called phase 4d.
- **A.5**: renaming and English code verified; "Still open" adjusted.

### 0.47 → 0.48 (pkarr)

- **2**: pkarr defined precisely: z-base32, DNS packet with TXT `_alligator.<z32>`,
  splitting into 255-byte character strings, BEP44 signature with time in µs, relay API
  `PUT`/`GET /<z32>`, order of the checks when reading.
- **11.4**: key `pkarr` (list of relays, default empty = off) and error code
  `conflict` (pkarr with metadata level 2).
- **A.3**: pkarr implemented ourselves instead of with libraries.
- **A.5**: findings on this; still open: a public relay and `https://` in Rust.
- **A.2**: phase 4c (our own DHT only for our own network) firmly scheduled.

### 0.46 → 0.47 (mDNS)

- **2**: mDNS defined precisely: query for `<bid>._alligator._tcp.local` (SRV, three
  days, QU), unicast response with SRV and A/AAAA for `<bid>.local`, TTL 10 s; no more
  TXT record with the blinded ID, no announcements; address filter; rules
  for reading.
- **11.4**: key `mdns` (default `true`).
- **A.3**: mDNS implemented ourselves instead of with libraries.
- **A.5**: findings on this; still open: IPv6 and a real LAN.

### 0.45 → 0.46 (`$lookup` and own record)

- **2**: table of address ranges (also `0.0.0.0/8`, `localhost`, `*.local`, CGNAT
  public); own record from `announce` or `listen`, `ttl` 3600 s, renewed after ¾;
  when dialing foreign addresses, `unix` is dropped as well.
- **7.1**: `$lookup`: 400 for wrong arguments; own record for every admitted
  peer, foreign ones with the right `$lookup`; one hop only over connections on which the
  node is allowed to send.
- **11.4**: key `announce` (only in `admin.config.get`).
- **A.5**: findings on this; multiaddrs in test peers and admin.

### 0.44 → 0.45 (Configuration, audit, revocations, schemas)

- **7.2**: validate schemas themselves (reasons `schema`, `t`, `key`, `value`, `opt`,
  `missing`); a service with a broken schema is not created.
- **8.8**: `seq` starts at 1 and increases by exactly 1; query from the gapless `seq`;
  IDs deleted after `until` are also removed from the authorizer.
- **9.3**: check items against `input`, first violation `400 input…`, cancel the handler.
- **11.4**: key `local`; revocation file with a third position (gapless `seq`);
  daily files of the audit log are truncated or deleted.
- **14.3**: cleanup also without new entries (hourly check).
- **A.5**: findings on this; JS cancels the remaining connection attempts.

### 0.43 → 0.44 (ML-DSA-65 in Rust, acceptance tests in profile pq)

- **A.3**: ML-DSA-65 in Go `crypto/mldsa`, in Rust `ml-dsa` 0.1.3.
- **4.1**: when fetching (`kem-ct-r = null`), the initiator SHOULD NOT send any `token-ref`s.
- **11.1**: `admin.config.set` also accepts `metadata`.
- **11.4**: read `.pq` files before `revocations/`; without a key, stored entries remain
  unchecked and are checked as soon as the key arrives.
- **A.5**: Rust checks seals and pq revocations; the revocation store learns the
  ML-DSA key from the authorizer; access, revocation and acceptance tests 3 and 3b also in
  profile `pq` across all three languages.

### 0.42 → 0.43 (Open points, part 1)

- **8.7**: CALLs wait for the tokens from the HELLO (both modes, at most until the
  deadline); NOTIFYs do not.
- **A.5**: token text form strict in Go, vectors `token_text`; revocation vectors
  reproducible; repetition of the Datalog evaluation after a timeout implemented.

### 0.41 → 0.42 (Findings from step 4.4)

- **2**: ticket with a strict form (base32 like the peer ID, whitespace only outside,
  deterministic CBOR, 0 to 16 addresses, `static-ek` only `pq`, 1 KB without
  `static-ek`), measured sizes instead of "about 2 KB", QR code in uppercase letters in
  alphanumeric mode and without `static-ek` (SHOULD).
- **Appendix C**: `ticket-payload` with 0 to 16 addresses.
- **A.5**: results from 4.4; JS verification of Ed25519 corrected (equation without
  cofactor computed ourselves, keys cached); still open: Go token text with padding bits,
  phone test of the QR code, flaky TS tests.

### 0.40 → 0.41 (Ed25519 rule in the code)

- **A.5**: torsion check for peer IDs and root IDs, `verifyEd25519` in JS (records,
  revocations), new vectors, fuzz corpus regenerated; still open: make the generator of the
  revocation vectors reproducible. The normative text is unchanged.

### 0.39 → 0.40 (Findings from step 4.3)

- **1**: peer IDs and root IDs without a torsion component; one rule for Ed25519 signatures
  outside of Noise and Biscuit (RFC 8032 without cofactor, `s < L`, canonical
  encoding, when verifying with cofactor additionally R without a torsion component).
- **2**: address record: strict form, `seq` ≤ 2^53−1 and `max(jetzt, letzte + 1)`,
  `ttl` 1 to 7 days, validity in ms, size with `static-ek` exact, store with
  results and eviction, filter only when publishing and dialing.
- **8.8**: revocations according to the Ed25519 rule from 1.
- **Appendix C**: limits for `seq` and `ttl` in the record.
- **A.5**: results from 4.3; still open: torsion check, R in JS, JS revocations.

### 0.38 → 0.39 (Findings from step 4.2)

- **2**: multiaddr subset normative (codes, rules for values, minimal varint,
  at most 512 bytes, canonical text form per RFC 5952, selectable forms, Happy Eyeballs
  with a 250 ms offset and cancellation of the remaining attempts).
- **11.1**: address of the local transport as `/unix/<pfad>`, named pipe on Windows.
- **A.3**: multiaddr without a library, own subset.
- **A.5**: results from 4.2; still open: cancellation in JS, switching the peers to multiaddr.

### 0.37 → 0.38 (Open items from 3b.5 implemented)

- **A.5**: local connections without per-IP limits and `admin.seed` locally are in the code
  (previously "Still open"). Normatively unchanged (9.2 and 11.1 since 0.35).

### 0.36 → 0.37 (Findings from the acceptance of phase 3b)

- **11.1**: `admin.roots.remove` with an invalid root ID `ERROR 400` before 404; "Identical
  responses" with the fields that necessarily differ between nodes.
- **A.5**: results of the phase 3b acceptance; still open: revocations, access and erasure
  across all nodes, acceptance in profile `pq`.

### 0.35 → 0.36 (Findings from step 3b.6)

- **14.4**: scope of access and erasure (as far as the node has the data; new
  stores MUST be included), log across all log keys, the whole audit log remains until the end
  of the retention period, revocations for the deleted tokens, open connections remain;
  "Deletion is not revocation".
- **11.1**: IDs 55 and 56 for `admin.privacy.*`; results per Appendix C.
- **Appendix C**: `privacy-export`, `privacy-delete`, `token-bundle`.
- **Appendix B**: descriptions now for 17 admin methods.
- **A.5**: results from 3b.6; access across all nodes still open.

### 0.34 → 0.35 (Findings from step 3b.5)

- **9.2, 11.1**: connections over the local transport do not count toward the per-IP
  limits (`connectionsPerIp`, `handshakeRate`); so far they counted together like one
  address, and many commands in a row failed silently.
- **11**: how the command line reaches a node (informative): local target from
  `node.json`, over the network with its own identity and token; target file without
  a key; retry silently failed handshakes (SHOULD); values as JSON and
  `hex:…`.
- **A.5**: results from 3b.5; per-IP limits for local connections and the identity of
  the admin locally still open.

### 0.33 → 0.34 (Findings from step 3b.4)

- **7.2**: validation against a schema normative: first violation with path and reason, fixed
  order (type, `enum`, `min`/`max`, children; keys per W5), reasons; `str` in
  UTF-8 bytes; numbers exact, NaN; `struct` strict, `map` without a key schema; `opt`
  in tuples only at the end; an unknown type never matches.
- **9.3**: order 404 → 400 (kind) → 403 → 400 (schema); form of the message; silently discard
  a NOTIFY with wrong arguments; "default limits without a schema" replaced by
  the size of a frame; `input` SHOULD be checked.
- **11.1**: `$describe` of the admin API with schemas (`vectors/schema.json`).
- **Appendix B**: `vectors/schema.json` created.
- **A.5**: results from 3b.4; `input` and checking of the schemas at creation still open.

### 0.32 → 0.33 (Findings from step 3b.3)

- **3**: named pipe as a byte stream.
- **8.10**: locally connected peers are admitted immediately, without a token and without a
  deadline.
- **9.2**: local connections count like one address for the per-IP limits.
- **9.3**: audit log `ip` is `null` for local connections.
- **11.1**: local transport normative: the same handshake (the client checks the peer ID),
  everything permitted, takeover protection applies only over the network; access only for the
  user (Unix `0600`, Windows access list with the SID, `PIPE_REJECT_REMOTE_CLIENTS`,
  exception Node.js); a second start fails; default address; `adresse` `lokal`.
- **11.4**: nodes from `node.json` also listen locally; key `local` planned.
- **A.5**: results from 3b.3; Unix socket and key `local` still open.

### 0.31 → 0.32 (Findings from step 3b.2)

- **8.10**: a peer with only invalid tokens sees 502 after the deadline, not 403.
- **9.2**: repeat a Datalog evaluation that ends because of time once (SHOULD).
- **11.1**: form and errors of all writing methods, IDs 40–54 as a specification;
  changes take effect immediately, one writer at a time; meaning of `admin.tokens.*`
  (own tokens); permitted keys of `admin.config.set`, takes effect after a restart;
  takeover protection with `adminRemote` in the authorizer. References to the CDDL point to
  Appendix C.
- **11.4**: key `adminRemote` (default `false`), folder `held/`, writing of
  `node.json` and `access.datalog` by the node, `held/` at startup.
- **Appendix C**: `group` (previously `gruppe`), `node-config`.
- **A.5**: results from 3b.2; `roots/<root-id>.pq` partially, repetition at the
  time limit and `metadata` in `admin.config.*` still open.

### 0.30 → 0.31 (Findings from step 3b.1)

- **9.2**: limit for the backlog of a live stream of the admin API (1024 items).
- **9.3**: reading the audit log from the daily files, broken end.
- **11.1**: form of `admin.status` and `admin.peers` (CDDL `admin-status`,
  `peer-info`), result of the streams, `version` = protocol version, `live`.
- **11.4**: key `metadata` in `node.json` (default 1).
- **14.1, 14.2**: `admin.peers` shows IP addresses; the admin API only for tokens that
  name its methods.
- **Appendix A**: `admin-status`, `peer-info`.
- **A.5**: results from 3b.1; `admin.log` reads files (done), `metadata` still open.

### 0.29 → 0.30 (Findings from step 3b.0)

- **8.10**: the deadline until admission is configurable (`admissionS`).
- **11.1**: `admin.roots.add` also takes the `root-pq-key` in profile `pq`.
- **11.4**: limit `admissionS` (1–60 s, default 10); order at startup (SHOULD);
  files of removed roots in `revocations/`; ML-DSA keys of the roots in
  `roots/<root-id>.pq`.
- **A.5**: results from step 3b.0; access from `node.json` is done, the
  storage of the ML-DSA keys still open.

### 0.28 → 0.29 (Acceptance of phase 3)

- **8.10**: at the node, the deadline until admission is measured from the end of the
  handshake.
- **A.5**: results of the phase 3 acceptance in profile `classic` (example 8.9, token
  with `!=`, security tests, deadline, warm connection +18 bytes); acceptance in profile
  `pq` is waiting for ML-DSA-65 in Rust, access from `node.json` for phase 3b.

### 0.27 → 0.28 (Findings from step 3.6)

- **9.2**: rate limit of the audit log (100 per second, count the rest).
- **9.3**: format of the entries, kinds with `detail`, peer and IP; what does not go into the log.
- **11.1**: `since` of `admin.log` in milliseconds.
- **11.4**: folder `audit/` with daily files and `keys`.
- **14.3**: BLAKE2s with key parameter; rotation and deletion of the `log-key`;
  notation and truncation of IP addresses; periods "older than".
- **CDDL**: `audit-entry`.
- **A.5, Appendix B**: results from step 3.6; `vectors/audit.json`; daily timer
  and broken daily files remain open.

### 0.26 → 0.27 (Findings from step 3.5)

- **7.1**: result of `$revocations` (`null` for an unknown root), in closed
  mode only after admission; error codes 400 and 404.
- **8.8**: strict checking of the entries (MUST); results when adding; response to
  `since`; query per root, not per connection; upper limit per query.
- **8.10**: `$revocations` is held back until admission; the deadline applies only
  until admission; a revoked token yields 403, the connection stays open.
- **9.2**: limit of 10 000 entries per query.
- **11.4**: format of the revocation store `revocations/`.
- **CDDL**: note on the encoding of the payload.
- **A.5, Appendix B**: results from step 3.5; `vectors/revocation.json`; gaps in
  `seq` remain open.

### 0.25 → 0.26 (Findings from step 3.4)

- **7.1**: error codes of `$token` and `$present` (400, 404); `$present` answers
  with `null` after the check.
- **8.7**: when presenting, the holder check comes last (a token of another peer
  does not count); at most `tokensPerPeer` references; the store is not
  trustworthy.
- **8.10**: check again when the deadline expires; held-back calls count against
  the limits and then run in order; `NOTIFY` before admission discarded;
  the peer is admitted, not the connection; the mode applies in both directions.
- **9.2**: warm-up takes the path of real calls.
- **11.4**: format of the token store `tokens/`.
- **A.5, Appendix B**: results from step 3.4; case `holder` in the authorizer.

### 0.24 → 0.25 (Findings from step 3.3)

- **8.2**: notation for v3.0 (`===`, `!($a === $b)`, `{…}`, `or`); the pre-check
  checks all Protobuf fields against an allowlist for v3.0, because biscuit-auth writes
  arrays into blocks with version 3 and Protobuf silently skips unknown fields.
- **8.3**: time in whole seconds; mapping of the arguments to `arg` (at most 16,
  which values, which strings); method names outside the rules yield no facts.
- **8.5**: tokens apply per peer, not per connection; cache per (peer, method);
  rejections because of a run limit are never stored; a new token empties the
  peer's cache, a revocation the whole cache.
- **8.6, 12.3**: sets with `{…}` instead of `[…]`.
- **8.7**: order of the checks when presenting a token.
- **9.2**: the facts limit applies to facts from the tokens (more is passed to the
  library); the step limit of biscuit-auth MUST be off.
- **A.5, Appendix B**: results from step 3.3; ML-DSA-65 in Go; new vector file for
  the authorizer.

### 0.23 → 0.24 (Findings from step 3.2)

- **1**: reference to the format of the seed file.
- **7, 8.3**: names only of ASCII letters, digits and `_ . : / -`, because the
  Unicode classes of the languages differ.
- **8.4**: format of `access.datalog` (only `group_right` and `group_prefix`, own
  parser, canonical text, at most 10 000 facts).
- **8.11**: a node in profile `pq` rejects roots from `classic` during setup.
- **9.2**: reference to the names and ranges of the limits.
- **11.4** (new): configuration of a node (`node.json`): keys, default values,
  ranges, strict checking, numbers, addresses, seed file, error messages.
- **A.5, Appendix B**: results from step 3.2; new vector files for Biscuit and
  configuration.

### 0.22 → 0.23 (Findings from step 3.1)

- **7, 8.3**: characters and length of names (letters, digits, `_ . : / -`, at most
  128 bytes); whoever issues tokens rejects other names and assembles the Datalog text
  themselves.
- **8.8**: COSE headers for revocations defined (`{1: -8}`, `{1: -49}` for ML-DSA-65,
  Ed25519 first); `seq` strictly increases; recommendation for `until` in tools.
- **8.11**: the seal remains valid after an attenuation.
- **11.2**: `root-pq-key` may be missing in the text form if the recipient knows it;
  sizes added.
- **11.3**: limits for KDF parameters when reading; passphrase at least 12 characters;
  file with the root's revocations next to the key file.
- **A.3–A.5**: measured values and results from step 3.1; ML-DSA in Go and Rust remains
  open.

### 0.21 → 0.22 (Findings from step 3.0)

- **8.2**: the version of every block is checked in the Protobuf itself, exactly 3 is allowed.
  New pre-check before the library (size, blocks, versions), the same in all
  implementations; whoever issues tokens checks the result in the same way.
- **8.7**: reference to the pre-check.
- **9.2**: always set the limits of the Datalog evaluation explicitly; parse policies only
  once and warm up the authorizer at startup.
- **A.3**: `biscuit-go` v2.2.3.
- **A.4, A.5**: sizes of the tokens and results of the spike; three open points
  resolved.

### 0.20 → 0.21 (Findings from step 2.8)

- **5**: batching means: everything that arises before the runtime waits for input
  again, including items that a handler sends one after another. In JavaScript, a
  microtask is not enough for this. Reason: TS sent each item individually (100 × `"hi"` =
  100 messages, 2401 bytes instead of 6 and 709).
- **A.2, A.4**: measured value from phase 2 for streams as the baseline for phase 6; phase 6
  gets load tests across languages.
- **A.5**: status of the interop check for phase 2; 429 only with a test switch; byte budget
  across languages only in phase 6.

### 0.19 → 0.20 (Findings from step 2.7)

- **4, 5.4 (W6)**: a HELLO is not unique because of `pad`; all fields before `pad` must be
  canonical. Otherwise the rule is: what a decoder accepts, the encoder encodes to
  the same bytes.
- **A.5**: status of the fuzzing and what a CI under Linux should take over.

### 0.18 → 0.19 (Findings from step 2.6)

- **5.2**: with the same initiator, the newer connection remains. A connection being
  torn down continues to serve incoming calls and closes only after a short time without
  traffic (2 s recommended). Differing views of the two sides still end with one
  connection. Pool per peer ID with a dial function of the application, dial once.
- **6.5, 9.2**: the byte budget may estimate the size, is exceeded by at most one
  message, items of finished calls no longer count; keep transport buffers
  small; note for applications that a full budget halts the whole
  connection.

### 0.17 → 0.18 (Findings from step 2.5r)

- **6**: row for Rust in the per-language table (`Input`/`Output` with `input_next` and
  `output_send`, `sink_open`, cancellation by `drop`).
- **7**: whoever offers nothing sends the hash of the empty manifest; there is no
  null hash. Libraries set it as the default and report a wrong hash clearly.

### 0.16 → 0.17 (Findings from step 2.5)

- **6**: table per language (caller, handler form, cancellation); Go calls the
  incoming call `Request`; a crash of a handler goes out as `ERROR 500` without text
  and to the hook; the lower level remains accessible.

### 0.15 → 0.16 (Findings from step 2.4)

- **6**: form of the libraries (informative): free functions `call`, `notify`,
  `source`, `sink`, `duplex`; handlers uniformly `(call)` or `(call, in, out)`;
  addressing by name or ID; cancellation checked before every read and send step;
  hook `onHandlerError`.

### 0.14 → 0.15 (Findings from step 2.3)

- **6.5**: a `NOTIFY` counts as an open incoming call for as long as its handler
  is running (MUST); above the limit it is still silently discarded.
- **6.2**: the end of the connection cancels running handlers, including those of `NOTIFY`s.
  Result and error of a NOTIFY handler are never sent, but SHOULD be reportable locally;
  calls by name check the kind locally.
- **9.2**: running NOTIFY handlers keep the connection open (idle timeout).

### 0.13 → 0.14 (Findings from step 2.2)

- **6.3**: "processed" means handed over to the application; credits for items that are only
  buffered are not allowed.
- **6.2**: items that arrived before the end of a call SHOULD still go to the
  application, and only then the end or the error.
- **6.5, 9.2**: the byte budget of 8 MB per connection is mandatory, because credits
  alone allow up to 64 MB.
- **6**: cancellation idiomatic per language (`AbortSignal`, `context`, `drop`).
- A.5: status from phase 2 (state machine in the connection, race detector on Windows).

### 0.12 → 0.13 (Findings from step 2.1)

- **Appendix E**: the callee now also has INPUT_CLOSED; `ITEM` after it → `ERROR 400`,
  a `DONE` without the input bit or a second `DONE` is ignored. Events in CLOSED
  and ABORTING added (discard the result after cancellation, no second `ERROR`,
  reject sending locally); `CREDIT` after 8 processed items as a row.
- **6.2**: the callee ends the call even with open input; its `DONE`
  always carries a result (also `null`); every `ERROR` from the caller, whatever its
  code, is acknowledged with `ERROR 499`.
- **6.3**: who has credits and who counts items; new credits only for open directions;
  credits and allowed items saturate at 2^53 − 1.
- Appendix B: `vectors/call-states.json` with 35 cases.

### 0.11 → 0.12 (Findings from phase 1b)

- **Static keys** (4.1): without `ek-r`, the initiator does not send a `static-ek-i`
  (MUST; yields the 9632 bytes for the first contact). Content of HELLO_R when fetching
  defined (`kem-ct`, `kem-ct-i = null`, `static-ek-r`); `static-ek-r` only after
  `kem-ct-r = null`. Flag in the cache whether the responder knows `ek-i` (SHOULD). At most
  two new setups per connection request (also 9.2). The responder closes a
  fetch connection immediately, without the waiting time for failed handshakes.
- Appendix C: lengths of the ML-KEM fields, null instead of an empty bstr, fields when fetching.
- A.4: measured values from phase 1b. A.5: encapsulation with fixed randomness in all three
  languages and `rekey_manually` in `snow` clarified. Appendix B: `vectors/noise-ik-pq.json` with
  five cases and the order of the ML-KEM randomness.

### 0.10 → 0.11 (Findings from phase 1)

- **Values and encoding** (new 5.4): value model W1–W8: floating-point numbers with integral
  values are encoded as integers, shortest form, NaN `f97e00`, map keys only text or
  integer, the decoder rejects non-canonical encoding, depth 40, frame fields at most
  2^53 − 1. `float` in schemas accepts integers (7.2). A.3: own codec instead of
  CBOR libraries.
- **HELLO** (4): size in profile `classic` corrected from level 1 on: +138 bytes per
  message, **498 bytes** instead of 496 (1.1, 5.3: handshake +276 bytes with `classic`).
  Metadata level 3 invalid; `HELLO_R` carries the applied level, a smaller one is a
  connection error; an unsupported level makes the handshake fail; `pad` of
  zero bytes; list and `pad` distinguishable by type. Calls of the responder wait until
  sending is released.
- **Manifest** (7): names and IDs unique, strictly sorted, names not empty and without
  `$`, IDs 8 to 2^53 − 1; note on sorting in JS; empty manifest with hash;
  a wrong `$manifest` result closes the connection. `$manifest`/`$describe` with
  arguments → 400 (7.1).
- **Calls** (6): responder IDs from 0; 502 must never be sent and is treated by the
  receiver as 500; `message` at most 1024 bytes; a result that is too large or cannot be
  encoded → 500; callers keep at most 64 of their own calls open (6.5). No internal
  error text with 500 (9.3). IPv4 in IPv6 counts as IPv4 (9.2).
- **Padding** (5.3): fixed choice of the `PAD` frames (one, otherwise an empty one plus the
  rest), receivers accept any split.
- A.4: measured values from phase 1, batching per language. Appendices B and C adjusted.

### 0.9 → 0.10

- **Load balancing by equipment** (13.5): providers additionally report their
  equipment `hw` (CPU cores and performance class, main memory, GPUs with VRAM,
  performance class and interfaces, network link), only in coarse classes without
  model names; `load` gets `gpu` and `vram`.
- **Needs of a method** (7.2, 13.5): `must` (hard limit), `should` (soft limit),
  `important` (which resource is decisive, also several); the form from 0.8 remains valid
  and counts as `should`.
  Examples depending on the kind of peer.
- **Selection** (13.5): filter by `must`, rate by the bottleneck of the important
  resources, measure the actual duration per provider and method (replaces the
  estimate from 5 measurements on), upper limit for reported performance.
- Privacy (14.1): equipment as metadata; Appendix C adjusted.

### 0.9, addendum 2026-12-20

- The comparison measurement against Alligator 1.x is dropped (A.2 phase 6, A.4). Only the
  traffic of Alligator v2 is measured.

### 0.8 → 0.9

- **Privacy** (new 14): personal data in the protocol, defaults (pkarr off,
  relays only from a list), retention periods, pseudonymous logs with a changing key,
  truncation of IP addresses after 7 days, access and erasure via
  `admin.privacy.export/delete`, record of processing activities, notification duties,
  transfers abroad. Takes the GDPR and the Swiss FADP into account.
- JS variant in TypeScript without a build step (Appendix A.1).
- Revocation entries with `until` (8.8), so that they can be deleted.
- No real names in tokens (8.3); logs MUST be deleted after 30 days (9.3);
  notification duties in an emergency (9.4); relay list and no connection logs at the
  relay (13.3).

### 0.7 → 0.8

- **Connections** (new 13):
  - Connection manager: automatic setup by peer ID (Happy Eyeballs), reconnection
    with a growing waiting time, persistent peers, no automatic retry except
    for `idempotent`.
  - Reachability: port mapping, `nat.observed`, `nat.dialback`.
  - Relay with `relay.reserve/connect/accept`; inside it, a complete Alligator v2 connection.
    Multiaddr code `alg-relay`.
  - Hole punching over TCP with `nat.punch`/`nat.sync`.
  - Load balancing at the caller for methods, streams and `notify`: providers report
    free CPU, main memory and bandwidth (`load.get`, `load.watch`); the caller
    chooses by expected waiting time, needs of the method and measured throughput.
- `"idempotent"` and `"needs"` in `$describe` (7.2), error code `503` (6.4), threats (9.1) and
  limits (9.2) added.

### 0.6 → 0.7

- **Friends removed** (8.1, 8.3, 8.5, 8.10, 11.1): rights now exist only via
  tokens. Full access for one's own devices via a token with one's own key as
  root (expiry, revocation, PQ seal). Without a token, only calls over the local
  transport are permitted. Policy `friend`, fact `friend` and `admin.friends.*` are dropped.
- The examples (8.3, 8.6, 8.9) use `contacts.` instead of `friends.` as the method prefix.
- **Relay, NAT traversal and load balancing** (3, Appendix A) become building blocks of our
  own.

### 0.5 → 0.6

- **Argument schemas** (new 7.2): `$describe` provides per method schemas for
  arguments, items and result in a small CBOR format.
- **Administration** (new 11): admin API with the prefix `admin.` that every implementation
  offers; local transport through which a fresh node can be set up;
  root list and settings local only by default. Text format for tokens
  (`alt1…`) and encrypted key file of the root (Argon2id, XChaCha20-Poly1305).
- **Workflows** (new 12, **optional and not yet decided**): connect methods from the network as a graph and offer them as a new method
  `flow.<name>` on a flow host; expressions in CEL; flow token with exactly the
  necessary rights; limits per run.
- Threat model (9.1), limits (9.2), comparison (10) and Appendices A–C extended.

### 0.4 → 0.5

- **PQ authentication of peers now instead of in v3** (1, 4.1): static
  ML-KEM-768 key from the seed, 68-byte peer ID with a hash of the key, three
  KEM exchanges in the HELLO, cache and fetch of static keys. Handshake 4720 bytes
  instead of 2502 bytes.
- **Hybrid roots** (new 8.11): root ID with ML-DSA-65, PQ seal over the signature of the
  authority block, `$token` delivers seal and key along with it; revocations with two
  signatures (8.8). The staged plan in 9.6 is dropped; it now states what is protected
  how.
- **Protection of metadata** (new 5.3): levels 0/1/2 with level 1 (Padmé padding) as the
  default, `PAD` frame (6.1), HELLO of fixed size, negotiation via `features` bits 0–1,
  cover traffic in level 2 with its own plaintext format.
- **Discovery** (2): blinded mDNS ID, encrypted pkarr entry, no
  LAN addresses in distributed records, optionally `static-ek` in records and tickets, one
  seed per network recommended.
- **Uniform failure** of the handshake (4), retention of logs (9.3), new
  limits (9.2), threat model extended (9.1).

### 0.3 → 0.4

- **Profile `pq` is the default** (1.1, new 4.1): ML-KEM-768 in the HELLO payloads,
  transport keys mixed via HKDF from Noise split, handshake hash and ML-KEM
  secret. Replaces Noise HFS. `classic` remains as an option.
- **New section 9, security**: threat model and non-goals (9.1), table
  of the limits for connections, handshakes, bytes, tokens, caches and records (9.2),
  requirements for implementations with argument checking, audit log and supply chain
  (9.3), emergency (9.4), time of day (9.5), quantum computers with a staged plan for
  signatures (9.6). The comparison is now section 10.
- **Closed mode as the default** (new 8.10): only admitted peers get
  `$manifest` and `$describe`, otherwise disconnection after 10 s.
- **Address records** (2): `seq` as time in ms, expiry `seq/1000 + ttl`, at most 16
  addresses and 1 KB, `external_aad`; foreign addresses such as loopback are not dialed.
  pkarr mapping defined.
- **Revocation** (8.8): `external_aad`, `$revocations` always permitted, query every 15 min,
  tokens at most 90 days.
- **Authorizer** (8.5, 8.7): rule for the decision cache made precise, limits for
  the evaluation, only valid tokens are stored.
- **Attenuation example** (8.6) corrected: the three checks excluded one another.
  Notes on `!=` and byte literals (8.2).
- **Time of day** (8.3, 9.5) and **Friends** (8.1): requirements added.
- **Duplicate connections** (new 5.2), **misaddressed calls** (6.2),
  **error codes for applications** from 1000 (6.4).
- **Appendix E**: state machine of a call.
- **Rust from the start** (Appendix A): all three languages in every phase. Also new in 8.2:
  tokens with blocks above version 3 are rejected in all languages.

### 0.2 → 0.3

- **Call IDs** (6.1, 6.2): an ID only becomes free once the caller has received `DONE` or
  `ERROR` from the callee. The callee acknowledges a cancellation with
  `ERROR 499`. This prevents late frames of a cancelled call from landing in the
  next call with the same ID.
- **Connection errors** (new 5.1): errors without an associated call close the
  connection without a further message. Local code 502 for open calls.
- **Frame size and nesting depth** (5): a frame fits into one Noise message;
  decoders limit the depth. `TCP_NODELAY` recommended.
- **Key checking** (1, 4): non-canonical and small-order keys are
  rejected, an all-zero DH result leads to abort. Note on `P`/`−P`.
- **Limit for open calls** (new 6.5) with new code 429.
- **Reserved IDs** (7.1): 0–7 instead of 0–3. New: `$describe` (4) and `$present` (5).
  Application methods start at 8, `echo` in the example now has ID 8.
- **Send block of the responder** (4) until the first transport message of the initiator.
- **HELLO**: the first field is now `features` (bit field, 0) instead of the version number.
  Size unchanged. Cost of the first `token-ref` corrected to 18 bytes.

## Appendix E: State machine of a call

Normative. Both sides keep one state per call ID. Each state has associated with it
the credits for sending and the number of items that may still be received (6.3).
`vectors/call-states.json` checks the tables step by step (Appendix B).

**Caller**

| State | Event | Action | New state |
|---|---|---|---|
| OPEN | sends `ITEM` (only with input bit, credit > 0) | credit − 1 | OPEN |
| OPEN | sends `DONE` (only with input bit) | input closed | INPUT_CLOSED |
| OPEN, INPUT_CLOSED | receives `ITEM` with output bit | to the application; more than allowed → send `ERROR 400` | unchanged or ABORTING |
| OPEN, INPUT_CLOSED | receives `ITEM` without output bit | send `ERROR 400` | ABORTING |
| OPEN, INPUT_CLOSED | receives `CREDIT n` | credit + n (for a non-existent direction: ignore) | unchanged |
| OPEN, INPUT_CLOSED | receives `DONE`/`ERROR` | result or error to the application, **ID free**; also with input still open | CLOSED |
| OPEN, INPUT_CLOSED | application cancels | send `ERROR 499` | ABORTING |
| ABORTING | receives `ITEM`/`CREDIT` | discard | ABORTING |
| ABORTING | application cancels again | nothing | ABORTING |
| ABORTING | receives `DONE`/`ERROR` | **ID free** | CLOSED |
| INPUT_CLOSED, ABORTING, CLOSED | application sends `ITEM` or `DONE` | reject locally | unchanged |
| any | connection ends | 502 locally (not after own cancellation) | CLOSED |

**Callee**

| State | Event | Action | New state |
|---|---|---|---|
| – | receives `CALL` | check limit (6.5), admission (8.10) and rights (8.5), start handler; rejected → send `ERROR` | OPEN or CLOSED |
| OPEN | receives `ITEM` with input bit | check credit (too many → `ERROR 400`, cancel handler), to the handler | OPEN or CLOSED |
| OPEN | receives `ITEM` without input bit | send `ERROR 400`, cancel handler | CLOSED |
| OPEN | receives `DONE` with input bit | input closed, to the handler | INPUT_CLOSED |
| OPEN | receives `DONE` without input bit | ignore | OPEN |
| INPUT_CLOSED | receives `ITEM` | send `ERROR 400`, cancel handler | CLOSED |
| INPUT_CLOSED | receives `DONE` | ignore | INPUT_CLOSED |
| OPEN, INPUT_CLOSED | receives `CREDIT n` | credit + n (for a non-existent direction: ignore) | unchanged |
| OPEN, INPUT_CLOSED | receives `ERROR` (any code) | cancel handler, send `ERROR 499` | CLOSED |
| OPEN, INPUT_CLOSED | handler sends `ITEM` (only with output bit, credit > 0) | credit − 1 | unchanged |
| OPEN, INPUT_CLOSED | handler ends | send `DONE` with result (also `null`) or `ERROR 500` or application code | CLOSED |
| OPEN | application has processed 8 items | send `CREDIT 8` | OPEN |
| CLOSED | frames for the ID other than `CALL` | ignore | CLOSED |
| CLOSED | handler ends or sends `ITEM` | discard result or item | CLOSED |
| any | connection ends | cancel handler | CLOSED |
