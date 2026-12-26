<!-- Translation of spec/SPEC.md, draft 0.175, git blob 553c2fcbbc1656640d96502cf745bfae66158e58. The German original applies. To see what changed in it since: git diff 553c2fcbbc1656640d96502cf745bfae66158e58 HEAD:spec/SPEC.md -->
# Alligator v2 – Protocol Specification (Draft 0.175)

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
| Connections   | connection manager, reachability, relay, hole punching, load balancing (section 12) |
| Privacy       | defaults, retention periods, pseudonymous logs, access and erasure (section 13) |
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

  ```
  Peer ID classic (34 bytes) | Prefix (0xED 0x01): 2 | Ed25519 public key: 32
  Peer ID pq (68 bytes) | Prefix (0x81 0x80 0xC0 0x01): 4 | Ed25519 public key: 32 | BLAKE2s-256(ML-KEM ek): 32
  ```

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
- **Ed25519 signatures** outside of Noise and Biscuit (address records 2, entries and answers
  of the DHT 2.1, revocations 8.8): verification follows RFC 8032 without cofactor,
  `[s]B = R + [k]A`. `s` MUST be smaller than L, R and A MUST be canonically encoded. An
  implementation whose library only verifies with cofactor (e.g. noble in JS) MUST additionally
  require that R has no torsion component; together with the rule for keys, all then decide the
  same way. R = neutral element is allowed (`vectors/address-record.json`, `parse_valid`).
- Peer IDs are always compared over all bytes, never via the derived
  X25519 key. The mapping Edwards → Montgomery depends only on `y`, so
  `P` and `−P` yield the same X25519 key. Whoever holds the private key for `P`
  can therefore also pose as `−P`. This is harmless, because both IDs can only
  belong to the same owner and tokens are bound to the full peer ID.
- **Text form**: multibase `b` + base32 (RFC 4648, lower case, without padding),
  56 characters (`classic`) or 110 characters (`pq`). Unambiguous regardless of
  upper/lower case. Only the `classic` form fits as a DNS label (≤ 63 characters). The
  protocol does not need that: pkarr uses an Ed25519 key of the day, mDNS a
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
  `varint(code)` and value; a value without a fixed length is preceded by `varint(length)`. A
  varint is unsigned LEB128, minimally encoded and at most 9 bytes long. A multiaddr has at
  least one part and at most 512 bytes. Unknown codes and names MUST be rejected, as must any
  deviation from the following rules, in the binary as well as in the text form:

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
  | `udp` | `0x0111` | 2 bytes, big endian | like `tcp` (since 0.121) |
  | `alg-dht` | `0x300004` | length + peer ID (valid according to section 1) | text form of the peer ID; only directly after `udp` and only as the last part (since 0.121) |
  | `quic-v1` | `0x01cd` | no value | no value; only directly after `udp`, and after it at most one `alg-relay` (since 0.157) |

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
  - **`udp` and `alg-dht`** (since 0.121) name start contacts of the own DHT
    (`dht.bootstrap`, 11.4): `<ip4|ip6|dns|dns4|dns6>/udp/<port>`, optionally with
    `/alg-dht/<peer-id>`. These forms are not dialable. In address records, tickets,
    invitations and `announce` they are invalid.
  - **`<ip4|ip6|dns|dns4|dns6>/udp/<port>/quic-v1`** (since 0.157), also followed by
    `/alg-relay/<peer-id>`, is an address for QUIC (3.2) and dialable since 0.167. Whoever has no QUIC
    (TypeScript, browser) or does not dial over it there at the moment skips it and takes the others. It
    does not count as an attempt then and does not hold up a path via a relay (12.1). In `listen` it stands
    without `alg-relay`, in `dht.bootstrap` it is invalid.
  - **Dialable** are `<ip4|ip6|dns|dns4|dns6>/tcp/<port>`, `/unix/<path>` (local transport,
    11.1), WebSocket `<ip4|ip6|dns|dns4|dns6>/tcp/<port>/ws` or `…/tcp/<port>/tls/ws`, each
    optionally with `/http-path/<path>` (3.1, since 0.87), QUIC `…/udp/<port>/quic-v1` (3.2, since
    0.167), and relay addresses: each of these TCP, WebSocket or QUIC forms followed by
    `/alg-relay/<peer-id>` (12.3, since 0.74; over WebSocket since 0.87). `dns4` and `dns6` resolve only IPv4 or IPv6 respectively. Other forms are
    readable but are skipped when dialing. A browser dials only the WebSocket forms (3.1). A `<path>`
    that begins with two slashes (`/` or `\`) is dialable only in the form `\\.\pipe\<name>`, without
    further slashes in the name (since 0.171): under Windows, all others lead to a foreign machine, to
    which Windows logs in with the user's account. The addresses also come from invitations and
    records, that is, from strangers.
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
    relay is wound down (12.1). The connection manager orders the addresses from its sources
    beforehand and gives direct paths a longer head start over those via a relay (12.1).
  - Implementations do not need a multiaddr library for this. The codes come from
    the multicodec table (`alg-relay` and `alg-dht` from the private-use range); `unix` is
    compatible with `go-multiaddr`. The vectors are in `vectors/multiaddr.json`.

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
    address a valid multiaddr according to the subset above without `alg-dht` and with
    `udp` only directly before `quic-v1`; `static-ek` only in profile `pq`.
  - `seq` is the Unix time of creation in milliseconds, at most 2^53−1. This
    survives restarts without a stored counter. A node takes
    `seq = max(now, last own seq + 1)`, so that a clock that has been set back does not make
    its records stale. `ttl` is in seconds, 1 to 604 800 (7 days). The record is valid up to
    and including `seq + ttl·1000` (ms); after that, and if `seq` lies more than 5 min (300 000
    ms) in the future, it MUST be discarded.
  - A record has at most 16 addresses and, without `static-ek`, is at most 1 KB in size:
    its length, with `static-ek` minus 1187 bytes (the `static-ek` as a `bstr`), is
    at most 1024. Larger records MUST be discarded.
  - **Store**: per peer ID the valid record with the highest `seq`. Results when
    adding: `ok`, `known` (exactly this record is stored), `old` (`seq` not
    greater; with equal `seq` the first one stays), `expired`, `future`, `invalid`.
    Expired records are dropped on reading. If the store is full (SHOULD be at most
    10 000 entries), the entry that expires earliest is evicted, on a tie the
    one with the smaller peer ID.
  - A record may contain any other valid multiaddr. Filtering happens when publishing (see
    below: LAN addresses only via mDNS) and when dialing other peers' addresses.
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
  `announce`. `seq = max(now, last own seq + 1)`, `ttl` SHOULD be 3600 s. The node recreates
  the record when the addresses change and when ¾ of the `ttl` has elapsed, and also puts it
  into its own store. `static-ek` is by default not included (1187 bytes more per response; the
  key comes on first contact, 4.1).
- **Dialing other peers' addresses**: addresses from records that a node has received via
  `$lookup` or pkarr MUST be discarded if they lie in the scopes `loopback`,
  `unspecified`, `multicast` or `local` (`unix` always points to one's own
  machine), likewise addresses that cannot be read. Otherwise an attacker could direct nodes at
  their own local services. Connection attempts per destination IP SHOULD be limited (section 9.2).
- **Only the peer ID asked for** (since 0.172): From an answer to `$lookup(P)` only the record of
  `P` goes into the node's own store. Nobody asked for any others in it; enough of them could push
  out all the honest ones (9.2).
- **Ticket** (for sharing, e.g. for bootstrap, config or QR codes):
  `"alg1" ‖ base32(CBOR [peer-id, [0*16 multiaddr-bytes], ? static-ek])`.
  - base32 as for the peer ID (RFC 4648, without padding, fill bits zero); it is generated
    in lower case, and case does not matter when reading. Whitespace before and
    after the ticket is ignored, whitespace inside it makes it invalid.
  - **Strict form** (MUST, otherwise the ticket is invalid): deterministic CBOR
    (byte-identical when re-encoded), array with 2 or 3 elements, `peer-id` valid according
    to 1, at most 16 addresses and each a valid multiaddr as in the record, `static-ek` only in
    profile `pq` and matching the peer ID. Without `static-ek` the CBOR bytes are at most 1024
    bytes long (with `static-ek` minus 1187, as for the record).
  - Size (seed 1, one IPv4 and one DNS address): `classic` 115 characters, `pq` 169,
    `pq` with `static-ek` 2 068; the peer ID alone 65 or 120.
  - **QR code**: the ticket SHOULD be encoded in upper-case letters in alphanumeric mode
    (`ALG1`, A–Z, 2–7; 5.5 instead of 8 bits per character) and without `static-ek`. Then
    version 5 or 7 suffices (error correction M); with `static-ek` it would be version 31. The
    receiver fetches the key on first contact (5).
  - **Whitespace and case** when reading (since 0.162): Before and after the text, spaces, tabs, CR
    and LF are removed, nothing else; upper-case letters are only A to Z. This way every language
    reads the same.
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
  - `flags`: bit 0 `confirm`, bit 1 `mutual`, bit 2 `device`, bit 3 `guest` (since 0.156, only
    with `device`: the inviting node is itself a guest in the network, 2.6); unknown bits are
    ignored and are preserved on re-encoding.
  - **Size**: tools and libraries MUST generate invitations of at most 300 characters
    (QR version 10, error correction M, alphanumeric mode). Addresses are added in
    the order of the candidates as long as they fit; one that is too long is
    skipped. If the invitation does not fit even without addresses (e.g. because of `net`),
    that is an error, not a truncation. Seed 1: `classic` peer ID only 104 characters, with
    relay 182; `pq` peer ID only 158, with IPv4 172, with relay (relay in profile `pq`) 291.
    With `net` or `device` there is therefore mostly no room for a relay in `pq` (with IPv4
    from an `appKey` of 6 characters on).
  - **Link**: an application puts its own prefix in front (`meinchat://invite/ali1…`);
    command and app use `alligator://invite/ali1…`. In an `http(s)` URL, the
    invitation is only in the fragment after `#`, never in the path or the query (those would go
    to the server). When reading: if the text contains `://`, the part after `#` applies,
    otherwise the part after the last `/`; an `http(s)` URL without `#` is invalid. The bare
    text always works.
  - **Code**: 16 bytes from the CSPRNG. The inviter stores only
    `code-hash = BLAKE2s-256(key = code, "alligator/2 invite")`; `id` = the first 8 bytes
    of it as 16 hex characters (lists, audit log).
  - **Path of the invitation** (since 0.148): An invitation is only as well protected as the
    path by which it reaches the invited person. Whoever reads it on the way can redeem it
    first; the inviter then sees a foreign peer ID (`admin.invites.ls`, audit log) and can
    revoke. Even a used one still reveals something: the peer ID of the inviter, their addresses,
    whether it was for an own device, and with `net` the `appKey`. With that, the finder can look
    for the node and connect until the key is renewed (2.6), but cannot call anything. Whoever
    exchanges it for one of their own is the one who invites: neither side notices this, and with
    `device` their node counts as an own device afterwards. Tools SHOULD say on creation how to
    pass it on: as a QR code directly from the screen, as a link over a messenger with end-to-end
    encryption, to a server over SSH or a store for secrets, not by e-mail or SMS. A revocation
    takes effect from then on; it does not undo what was called before.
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
    longer be retrieved. Addresses: with reachability `private` or `unknown` (12.2) first the
    relays with a held reservation (12.3), then the addresses of its own record, then the
    bound listen addresses except `0.0.0.0` and `::` (since 0.107; a node in the LAN or on
    127.0.0.1 without `announce` otherwise has none), without duplicates, as many as fit into
    300 characters. The node names the remaining ones in the response (`omitted`, since 0.127).
    Tools SHOULD warn if because of this no relay or no address at all is included: behind a
    router the invitation can then not be redeemed from outside. Warnings and logs contain
    neither the invitation nor the `appKey`. `device` also sets `mutual`; with `net` or
    `device` the `appKey` is included. With `device` there is only one use (otherwise
    `ERROR 400` `args[0].uses: 1 for an own device`, since 0.162).
  - **Data record** `invites/<id>` (`invite-record`, Appendix C): `code-hash`, groups,
    remaining uses, `expires`, `valid-s`, `flags`, `anywhere`, time of creation,
    note and `net` (each `null` if empty) and the redemptions; **never the code**. The third
    field of a redemption is unused (since 0.148): a node writes 0 and accepts any number when
    reading, so that tokens from older data records remain revocable. Deterministic CBOR,
    written via a temporary file and renaming. When reading, the strict form applies
    (byte-identical when re-encoded, types and lengths as in Appendix C) and the name MUST be
    the `id` of the `code-hash`; any other data record is ignored. If the invitation is expired
    or used up and no token of a redemption is still valid, the node deletes the data record
    (at the latest on `admin.invites.ls`).
  - **Closing** (`admin.invites.close`, 11.1, since 0.162): The remaining uses become 0, the tokens
    of those who have redeemed it stay valid. **Every revocation closes the invitation too**, no
    matter whether by `admin.invites.revoke`, an own device, a loss report or an erasure (13.4):
    whoever has been revoked still knows the code, and a new peer ID costs nothing. For the others
    one creates a new one.
  - **Token** of a redemption (from the invitation root): authority block in this order
    `holder(hex:B);`, per group `group("g");`, `valid_s(<valid-s>);` (since 0.162, for renewing at
    another device), `check if time($t), $t < now + valid-s;` and, without `anywhere`,
    `check if node(hex:A);` with the peer ID of the inviter. Only groups that are still in
    `invite.groups` now are issued, also when renewing (since 0.162); if none is left, the node
    refuses. After issuing, the pre-check (8.2), in profile `pq` the seal (8.11). The node signs
    revocations with the invitation root itself (8.8, in profile `pq` both signatures).
  - **Redeeming** (since 0.84, PLANUNG EL9–EL12, IE1–IE6): B connects to A (as in D4,
    in profile `pq` on first contact with fetching of the static key, 4.1) and calls
    `$invite [code]` (7.1), even before admission. A checks in this order:
    arguments (`400`), look up `code-hash` and compare in constant time, rate limits (9.2, `429`),
    deadline, uses, excluded ones (since 0.163, see below), confirmation. Every rejection is
    `ERROR 403` with the text `invite`; only the audit log names the reason (9.3). For an
    invitation with `confirm`, A waits for the confirmation (see below). Then A issues the token,
    deducts one use, enters the redemption (peer ID, time, `until`, token) into the data record
    and responds `[root-id, token-result]`. Two simultaneous redemptions of the same invitation
    are mutually exclusive. If the same peer ID calls again while its redemption is in the data
    record and has not expired, it gets its last token back without a new use, even after the
    deadline or the last use (interrupted connection). The new token immediately counts as
    presented (8.7): A puts it into its store, and B is admitted. While `$invite` is running, the
    admission deadline is suspended (8.10). The code is never in the HELLO.
  - **Accepting** at B (since 0.84, PLANUNG EL16, IE7–IE9; `acceptInvite` /
    `AcceptInvite` / `accept_invite`, `admin.invites.accept`): read the text, compare `net` with
    one's own keys (`accept`, 2.6; exception there under "If the inviter is gone"), dial A,
    `$invite`, then B checks the token itself: pre-check (8.2), Ed25519 signature with the key
    from the root ID, in profile `pq` `root-pq-key` against the hash in the root ID and the seal,
    `holder` = own peer ID. B puts it into `held/` with the companion file `held/<token-ref>.root`
    (11.4). B's authorizer does not learn the invitation root: the token permits nothing at B. The
    result states whether A got a counter-token (since 0.85).
    **An invitation for an own device** (bit `device`) is accepted by B only if the caller
    explicitly asks for this (`device`, since 0.162), otherwise `ERROR 400`
    `an invitation for an own device: accept it only with device`, and likewise the other way round
    (`not an invitation for an own device`; in the library `acceptDevice` / `AcceptDevice` /
    `accept_device`): the bit is set by whoever writes the invitation, and after that their node
    has all groups at B and may report other devices as lost. Tools MUST say this beforehand and
    ask.
  - **Confirmation** (since 0.85, PLANUNG EL14, IC2–IC5): with the bit `confirm`, A waits,
    after checking deadline, uses and `back`, for a human, at most 110 s (that is,
    within the suspended deadline, 8.10). The pending redemption is shown by
    `admin.invites.pending` and the library's hook (`onInvite` / `OnInvite` /
    `on_invite`) with note, peer ID of B and groups. This way A sees who redeems; the
    confirmation does not detect an exchanged invitation. The first decision (hook or
    `admin.invites.confirm`) applies. No, no answer or an end of the connection: `ERROR 403`
    `invite`, audit `declined <id>`, no use consumed. After the yes, A rereads the data record
    and checks deadline and uses once more. The same peer ID again needs no confirmation.
  - **Counter-invitation** (since 0.85, PLANUNG EL15, IC1, IC6, IC7): if the invitation has
    the bit `mutual` and B specifies `back-groups` (1 to 4 groups from its own
    `invite.groups`), B uses its invitation root to issue a token for A (these
    groups, `node` = B, 90 days), puts it into a separate data record in `invites/` (bit
    `mutual`, no uses, code never shown) and sends it along as
    `back = [root-id, token-result]`. A checks it like `admin.tokens.put` with root ID
    (holder = A; errors `ERROR 400` `back rejected: <reason>`, without a use) and after issuing
    puts it into `held/` with `.root`. Without the bit, A ignores `back`, and B sends none. If
    redeeming fails, also because of an invalid answer (since 0.162), B immediately revokes a
    newly issued counter-token; after success B adds it for A to authorizer and store, A is
    immediately admitted on the connection and may call the groups at B.
    A keeps **one** counter-token per redemption (since 0.162): if B redeems once more, the new one
    replaces the old one. `held/<ref>.from` contains the line `back <id>` (11.4). With that, A shows
    it only to B, for an own device to all, and A renews it at B like any other. Before that, a
    guest could deposit any number of them and push out the tokens of others (8.7: at most 8 per
    connection), and after 90 days it was gone. If A already has the same token for another reason,
    it stays as it is.
  - **Revocation** of a redemption (since 0.84, `admin.invites.revoke`, PLANUNG EL18, IE10):
    per token one entry with the invitation root (`seq` after the highest known,
    `until` of the redemption), immediately into store and authorizer, also for open
    connections; after that the redemption is removed from the data record. Since 0.162 (PLANUNG
    IW4, GS85) this closes the invitation, it has no uses left: whoever loses their token knows its
    text and would otherwise come back with a new key pair. This applies to every revocation of a
    redemption, also after `node.devices.revoke`, for a lost device and for the erasure (13.4).
    Whoever has already redeemed it keeps their token and still gets it back.
  - **Excluded ones** (since 0.163, PLANUNG GS85): If the caller is excluded from the network or
    waiting for that (2.6), or if such a one has already redeemed the invitation, A closes it
    likewise and refuses (`ERROR 403` `invite`, audit `closed <id>`). For one who is still waiting,
    this applies only to invitations that already existed when they came onto the list: a newer one
    is meant for them.
  - **Renewing** (since 0.86, PLANUNG EL17, IR1–IR6): `node.invite.renew [? token-ref]`
    (ID 66, kind 0) exists only on a node with `invite`; every admitted peer may
    call it without a right of its own (like `node.nat.*`, 12.2). A looks for a redemption of
    the caller that has not yet expired (with `token-ref` the one with this token, otherwise
    the due one that ends first), and renews only if at most one third of
    `valid-s` is left: `(until − now) · 3 ≤ valid-s`. Otherwise `ERROR 403` `no redemption`
    (also for tokens of other roots, after revocation and erasure) or `not due`; other
    arguments `ERROR 400` `[? token-ref]`. The new token has the same groups and checks and the
    deadline now + `valid-s`; the redemption keeps the previous and the new token (older ones
    have then expired) and the new `until`, so that a revocation hits both. It immediately
    counts as presented (8.7), audit `invite` `renew <id>`, result `[root-id, token-result]`.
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
    lost devices (only if there are any, at most 16; B ignores what goes beyond that); B writes them
    into `held/<ref>.from`.
    As soon as there are own devices, `anywhere` is the default for new invitations.
  - **Renewing at another device** (since 0.94, PLANUNG EL24, IG5, IG11; rules since 0.162): if the
    caller has no redemption at L but names `token-ref`, L renews a presented
    token from the root of an own, not lost device H with **its** root, if
    - it **is valid at L now**: not expired, not revoked, all checks fulfilled. A token that is valid
      only at H (`check if node`) is renewed only by H;
    - it has only the authority block and in it only the check of the deadline, without a second way
      (`or`) and without a further condition: the new one would be allowed to do what a further
      block or check forbids;
    - it names `valid_s`, 1 h to 90 days, and at most one third of that is left (otherwise
      `not due`). A token without `valid_s` (before 0.162) is renewed only by H.

    The new one has the groups that the old one confirms at L, as far as they are in L's
    `invite.groups`, **the same deadline** `valid-s` and no `check if node`. Otherwise one hour at H
    would turn into a quarter of a year on all devices. After `valid_s` it names the devices on
    whose word it rests: `via(hex:H);` and one more for each device that is already in the old one,
    without L itself, at most 16. If one is in it that L does not know as an own, not lost device, L
    refuses: it would learn nothing of the loss of that one. For this, L creates a data record with
    the same devices (`via`, Appendix C), at most 8 per caller and device; if the same caller calls
    once more with the same groups and the same deadline and the data record names all devices of
    its token, it gets from it the last token or, if that is due, the next one. Otherwise
    `ERROR 403` `no redemption`. B asks the inviting node first, then the other devices from
    `.from`, each over an open connection; another device answers with its root ID. B remembers
    the one that invited (line `inviter`, 11.4).
  - **Joint revocation** (since 0.94, PLANUNG EL24, IG6, IG10): after
    `admin.invites.revoke`, every own, not lost device receives
    `node.devices.revoke [peer-id]` (ID 75) for each revoked peer that is not an own
    device; it first asks the caller for new revocations of its invitation root (8.8, since 0.162;
    otherwise the peer could immediately have another one renewed here with the old token) and then
    revokes all redemptions of this peer (result the number of entries). Only own, not lost
    devices may call it, otherwise `ERROR 403` `not an own device`. Notifications go only over
    open connections (the node does not dial for this): immediately, on every new connection and
    every 10 minutes, at most 10 s each; success or `4xx` other than `429` ends them, otherwise
    they remain in `invites/devices`. Manually: `syncInvites` / `SyncInvites` / `sync_invites`.
  - **Device lost** (since 0.94, PLANUNG EL25, IG7, IG8): `admin.invites.lost [peer-id]`
    (ID 78) on another device marks it as lost, removes its root from
    `roots` and own tokens of this root from `held/`, revokes all redemptions of the
    device **and all tokens that the node has renewed for this device** (`via`, since 0.162), and
    reports it to the other devices with `node.devices.lost [peer-id]` (ID 76; there the same
    without forwarding the report) and to every own contact with `node.invite.gone [peer-id]` (ID
    77). A contact accepts the report only if a `.from` group (inviting node with `devices`,
    without `lost`) contains the caller and the target, otherwise `ERROR 403`
    `not a device of your inviting node`; then it enters the target in these groups as `lost`. If
    the target invited the contact itself (`inviter`), the contact also revokes everything it gave
    the target, e.g. the counter-token: the inviter has named the reporting one as its device.
    With any other target it does not (since 0.162): nobody checks whom someone names as their
    device, and so they could lock out other guests or devices of the contact. That is why such a
    report counts for the network key (2.6) only for the inviter, or if the contact follows it
    anyway (line `key`), and never for own devices.
    A lost device can no longer report anything afterwards. Whoever was invited via the lost device
    needs a new invitation: with its root the thief can issue a token for anyone, and nobody can
    tell these from the real ones. Since 0.156 the node also excludes it from the network and
    renews the `appKey` (2.6), if it may do so. Limit: a device knows only its own contacts.
    Every device that reports the loss or hears of it also revokes all tokens that it has renewed on
    the word of the lost device (`via`; PLANUNG IW1, GS83): this way the thief could get one for a
    key pair of their own. Data records from before 0.162 name no device and therefore count for
    every own one (since 0.163): they are without `via`, without bits and uses, and already expired
    when created. These contacts receive `node.invite.gone` like the others. Whoever then no longer
    has a valid token does not get the new `appKey`.
  - Vectors: `records` and `invalid_records` in `vectors/invite.json`.
- **Network key** for blinded discovery: `k_net = BLAKE2s-256(key =
  "alligator/2 net", UTF-8(appKey))`. It protects only as long as the `appKey` is secret.
  Which `appKey` currently applies is stated in 2.6.
- **Discovery** has six sources. The connection manager asks them at the same time (12.1); the
  numbers are not a ranking:
  1. the local address book (cache of the address records),
  2. mDNS in the LAN (only with `mdns`, off by default, 11.4; vectors `vectors/mdns.json`). Instead of the peer ID, a
     **blinded ID** that changes daily is used everywhere:
     `bid = base32(BLAKE2s-128(key = k_net, "mdns" ‖ peer-id ‖ uint32be(day)))` with
     `day = floor(Unix time / 86400)` (26 characters, lower case). Outsiders without the
     `appKey` see only random values.
     - **Query**: whoever is looking for `P` sends from any UDP port to
       `224.0.0.251:5353` a message with a random ID and one question for
       `<bid>._alligator._tcp.local`, type SRV, class IN with QU bit, with the `bid` of today. In
       the first hour of a day (UTC) a second one with that of yesterday is added, in the last hour
       one with that of tomorrow, because clocks differ (since 0.172; before that always all three:
       whoever listened in could thus follow from day to day that someone is looking for the same
       peer). Without an answer it repeats them after 1 s.
     - **Response**: a node answers only a question for its `bid` of today
       (type SRV or ANY, class IN; not responses, opcodes ≠ 0 or `TC`), namely
       by unicast to the sender IP and port (like "legacy unicast", RFC 6762 6.7): same
       ID, flags `0x8400`, the question repeated, one SRV entry with the TCP port and the
       target `<bid>.local` as well as one A/AAAA entry each for it, TTL 10 s, without
       name compression. There are no TXT, PTR or host names and no
       unsolicited announcements: whoever is not already looking for the node sees
       nothing in the LAN. A node answers only senders in the LAN: from the scopes `lan` and
       `loopback` or from the same /24 (IPv4) or /64 (IPv6) as one of its addresses. It sends
       at most 20 responses per second, at most 5 of them to the same IP (both since 0.172).
     - **Several responses** (since 0.172): Everyone in the LAN sees the query, so anyone can answer
       it too. That is why it is not the first response that decides: until 3 s have passed, the
       searcher takes one response each from the first 4 senders (IP and port) and dials their
       addresses immediately. It skips addresses that do not belong to the LAN according to the rule
       above. This way a wrong response does not hold up the right one and steers nobody to a
       foreign machine on the Internet.
     - **Addresses** in responses and when reading: without unspecified, multicast and IPv6
       link-local (not dialable without a zone); loopback only if the query or response
       came over loopback; without duplicates, at most 16. With `listen` on `0.0.0.0` or
       `::`, the node states the addresses of its interfaces. If `listen` contains several TCP
       addresses, the first one applies, for IP and port (since 0.126). mDNS does not state addresses
       for QUIC.
     - **Reading**: messages up to 9000 bytes; name compression only with pointers backward, to
       an earlier place in the message; every format error (truncated, trailing bytes,
       A/AAAA/SRV with wrong length, label types 0x40/0x80) discards the whole message. A
       matching one is a response with the same ID, QR, opcode 0, RCODE 0 and an SRV for one of
       the names asked for; the addresses come from A/AAAA for the SRV target.
     - **Asking sparingly** (since 0.100): a node asks only when it needs a connection and
       has none open (12.1), never in advance and never at metadata level 2. After a search
       without an answer, it does not ask for this peer again for 10 min; after a network
       change (12.1) it does so again immediately.
     - After that the searcher dials the addresses with the peer ID: Noise IK checks the
       key, a forged response costs only one attempt. It fetches the address record
       if needed over the connection (`$lookup`).
  3. pkarr (optional, **off by default**, 13.2; vectors `vectors/pkarr.json`): under
     pkarr, a peer is found by a z-base32-encoded Ed25519 public key (`z32`: 52 characters,
     alphabet `ybndrfg8ejkmcpqxot1uwisza345h769`, fill bits zero). Since 0.155 this is no longer the
     one from its peer ID, but a **key of the day** as in 2.5, though with a label of its own:
     `h = clamp(BLAKE2s-256(key = k_net, "pkarr blind" ‖ peer-id ‖ uint32be(day)))`, `z32 = z-base32([h]A)`
     (blinding as in 2.1). Only those who know the `appKey` **and** the peer ID can compute it: whoever knows only the
     peer ID and reaches the relay no longer sees whether and when the node publishes.
     - **Packet**: a DNS message (ID 0, flags `0x8400`, without name compression) with
       one TXT entry `_alligator.<z32>`, class IN, TTL 3600 s. Its content is the
       **encrypted** ticket without `static-ek`, with the same addresses as the node's own
       record (only `public`, see above):
       `base32(nonce ‖ ChaCha20-Poly1305(k, nonce, CBOR [peer-id, [* multiaddr]]))` with
       `k = BLAKE2s-256(key = k_net, "pkarr" ‖ peer-id)` and a random 12-byte nonce,
       split into character strings of at most 255 bytes. Since 0.155 the node fills it up, as in
       2.5, to 512 or 995 bytes, otherwise the length would reveal which names of two days belong
       together; a reader accepts up to 1000 bytes.
     - **Signature** as in BEP44: with the blinded key (2.1) over
       `"3:seqi" ‖ t ‖ "e1:v" ‖ length ‖ ":" ‖ packet` (numbers decimal), `t` = Unix time in
       microseconds.
     - **Only self-operated relays** (decided 2026-12-21): a relay belongs to one's own
       network, stores the entries itself and does not pass them on to any other service. For
       worldwide search there is the own DHT (2.1) and, only on request, the public Mainline
       DHT (2.5).
     - **Relay** (HTTP as in pkarr): `PUT /<z32>` with
       `signature (64) ‖ uint64be(t) ‖ packet`, response 2xx (409: older than known);
       `GET /<z32>` returns the same payload or 404. The relays are listed in `pkarr` (11.4). A
       node publishes on startup and again after ¾ of the TTL, under the name of the day (UTC).
       Whoever searches asks for that of today, in the first hour of a day also for that of
       yesterday; of two entries, the newer one applies.
     - **Several relays, failure** (since 0.172): The node gives its entry to all relays at the same
       time, with a deadline of 10 s. If one does not take it, the others have it nevertheless; the
       node starts and tries again after 1, 2, 4 … min, at most every 45 min. It reports what went
       wrong at startup (`pkarrError`, 11). It never reads more from a relay than an entry can have,
       and it does not follow a redirect (`3xx`).
     - **Reading** in this order, every error discards the entry: size
       (72 + 12 to 72 + 1000 bytes), signature, time (at most 5 min in the future), DNS
       according to the rules above, TXT `_alligator.<z32>` (class exactly IN, name
       case-insensitive), decryption, ticket (valid, the same peer ID, without
       `static-ek`). The addresses are filtered like other peers' addresses (above); the Noise
       handshake then checks the key, an old entry costs only one attempt.
     - What remains visible to the relay are the IP addresses of publisher and searcher and
       which name comes when. At metadata level 2, pkarr is switched off.
  4. method `$lookup` at connected peers, relays first (7.1, 12.1).
  5. the own DHT (2.1–2.4, since 0.128; off by default, 13.2): finds a peer of the same network
     with only its peer ID, without a relay and without common acquaintances.
  6. the public Mainline DHT (2.5, since 0.142; off by default, 13.2): the same without a
     single server of one's own, but nodes of strangers worldwide see the IP.

### 2.1 DHT: keys and formats (since 0.121)

The own DHT is a Kademlia DHT only for the nodes of one `appKey`, off by default (`dht`, 11.4).
It stores only address records, encrypted and under a key that changes daily. This section
defines the formats, 2.2 the table and the store, 2.3 the UDP service and 2.4 how a node
searches, publishes and finds its first contacts. Vectors: `vectors/dht.json` and
`vectors/dht-blind.json`.

- **Keys and locations** (`day = floor(Unix time / 86400)`; `A` the Ed25519 key from the peer
  ID, L the order of the base group):

  ```
  k_dht     = BLAKE2s-256(key = k_net, "dht")
  node-id   = BLAKE2s-256(key = k_net, "dht node" ‖ peer-id)
  h         = clamp(BLAKE2s-256(key = k_net, "dht blind" ‖ peer-id ‖ uint32be(day)))
  blind-key = [h]A
  target    = BLAKE2s-256("alligator/2 dht key" ‖ blind-key)
  k_rec     = BLAKE2s-256(key = k_net, "dht rec" ‖ peer-id ‖ uint32be(day))
  ```

  `clamp` as with X25519: clear bits 0–2 and 255, set bit 254. `node-id` is the location of a
  server, `target` that of an entry. `A` MUST be valid according to section 1, otherwise the
  result would depend on when a library reduces modulo L.
- **Day key**: Only the owner of the seed forms the private part. With `a` and `prefix`, the
  two halves of `SHA-512(seed)` according to RFC 8032 (`a` with clamping), `a' = h·a mod L` and
  `prefix' = BLAKE2s-256(key = prefix, "alligator/2 blind prefix" ‖ blind-key)`; signing uses
  `a'`, `prefix'` and `blind-key` as in RFC 8032. The result is an ordinary Ed25519 signature,
  verified according to section 1. `a'` is as secret as the seed (`a = a'·h⁻¹ mod L`) and MUST
  NOT be stored or passed on.
- **Entry**: `dht-entry = [blind-key, seq, exp, ct, sig]` with

  ```
  plaintext = uint16be(n) ‖ record (n bytes) ‖ zero bytes             ; always 770 bytes
  ct        = nonce (12) ‖ ChaCha20-Poly1305(k_rec, nonce, plaintext) ; always 798 bytes
  sig       = Ed25519(day key, "alligator/2 dht entry" ‖ CBOR [blind-key, seq, exp, ct])
  ```

  The record is an address record (2) without `static-ek`, at most 768 bytes, with the
  addresses of the node's own record (only `public`, with `"scope": "lan"` also `lan`); later
  ones that do not fit are dropped. `seq` is that of the record. `exp` (Unix time in ms, the
  last valid moment) is at most the end of the record and at most 1 h after the end of the day.
  The fixed length does not reveal how many addresses a peer has; otherwise entries of
  different days could be recognized by it as the same ones. For the same reason every day MUST
  get its own record with its own `seq`.
- Whoever stores an entry can only check form and signature and learns neither to whom it
  belongs nor what is in it.
- **Reading an entry** for a peer ID and a day, in this order: `blind-key` matches; signature;
  `seq` at most 5 min in the future; `exp` not passed; `exp` at most 1 h after the end of the
  day; decryption and zero bytes; record valid, from this peer ID, without `static-ek`; `seq`
  equal to that of the record; `exp` at most the end of the record. Every error discards the
  entry. The addresses are then filtered like other peers' addresses (2).
- **Packet** (UDP, without a handshake): `nonce (12) ‖ ChaCha20-Poly1305(k_dht, nonce,
  plaintext, aad = "alligator/2 dht")` with
  `plaintext = uint16be(n) ‖ message (n bytes) ‖ zero bytes` and a random nonce. Since
  0.157 the two highest bits of its first byte are 0 when a node sends, so that the packet can be
  told apart from other protocols on the same port; a receiver accepts any nonce. The whole
  packet has exactly **256 bytes** (`ping`, its answer, answer to `store`), **416 bytes**
  (`find_node`, `find_value`) or **1232 bytes** (their answers, `store`). This way none is
  fragmented, an answer is at most three times as large as the request, and hit and miss have
  the same size. Another size, one that does not match the type, a wrong key or a byte other
  than zero in the filling: discarded, without an answer.
- **Messages** (CBOR, strict form as for the record, CDDL in Appendix C):

  | `type` | Name | Request | Answer (`type + 128`) |
  |---|---|---|---|
  | 0 | `ping` | `[]` | `[[ip, port], tcp-port / null]`: address from which the request came, and TCP port of the answering node |
  | 1 | `find_node` | `[target]` | `[[0*8 contact]]` |
  | 2 | `find_value` | `[target]` | `[1, dht-entry]` or `[0, [0*8 contact]]` |
  | 3 | `store` | `[dht-entry]` | `[result]`: 0 `ok`, 1 `known`, 2 `old`, 3 `expired`, 4 `future`, 5 `invalid`, 6 `far`, 7 `full` |

  Request: `[type, txid, t, content, ? [peer-id, tcp-port / null]]`, `txid` 8 random bytes, `t`
  the Unix time in seconds. The last part is present only if a server asks; a client does not
  name itself. Answer: `[type + 128, txid, content, peer-id, sig]` with `sig` = Ed25519(key of
  `peer-id`, `"alligator/2 dht msg" ‖ CBOR [type + 128, txid, content, h]`) and `h` =
  BLAKE2s-256(bytes of the request, that is, of the message from its packet). `h` is not in the
  answer; since 0.172 it belongs to the signature. Otherwise somebody on the way could put the
  `txid` of one request into another one and pass off the honest answer to that one as the right
  one, for example "I do not have this entry". The answer is fresh because the asking node chose
  the `txid`. `contact = [peer-id, ip, port]` with the UDP port. An `ip` has 4 or 16 bytes, IPv4
  always 4 (`::ffff:a.b.c.d` is invalid); ports are 1–65535. Unknown `type`, unknown result, wrong
  form or a rest after the message: discarded, without an answer.

### 2.2 DHT: routing table and store (since 0.122)

The own DHT (phase 4d, A.2; off by default) connects only nodes with the same `appKey`. Its
servers remember other servers (`contact`) in a routing table and store address records for
others as entries under a target (`target`). Table and store are pure functions without a
network, the service (2.3) uses them. The vectors (`vectors/dht-table.json`) define every
behavior here exactly.

**Structure of the table**: Node IDs and targets have 256 bits, their distance is XOR. A bucket
contains the nodes that have exactly the same number of leading bits in common with the node's
own ID, at most 20 contacts and in addition at most 4 replacements, both in the order of their
last answer. The order depends only on the answers, never on the clock. Searches and answers
name only contacts, no replacements.

**Adding**:
- Whoever appears as a server in a request or is named in an answer is only a **candidate**.
  The node asks it with `ping`, nothing more. Into the table comes whoever has answered a
  request of the node itself with a valid signature.
- Never added and never asked are the node's own ID, port 0 and addresses from the scopes
  `unspecified` and `multicast` (2); `lan` only with `"scope": "lan"`, `loopback` only if the
  node itself listens only on loopback. IPv4 in IPv6 (`::ffff:a.b.c.d`) counts as IPv4
  everywhere.
- **Diversity**: Per bucket at most `perSubnet` (default 2, 0 = no limit) nodes from one /24
  (IPv4) or /48 (IPv6), contacts and replacements together, counted only in the scope `public`.
  Since 0.134 the same limit also applies across all buckets when the node determines the
  closest contacts to a target: from such a network, only the `perSubnet` closest come first,
  further ones after all others. Near the node's own ID there are many buckets, and a single
  network could otherwise have two places in each of them.
- If the bucket is full, the new node becomes a replacement, and the node asks the contact that
  has not answered for the longest time with `ping`. If it answers, it stays. If the 4 places
  for replacements are taken too, the node does not ask new ones at all.

**Dropping out**:
- After 3 unanswered requests in a row a contact drops out; every answer sets the number to 0.
  If another one is waiting for the place, the node asks again immediately after every failed
  attempt instead of waiting for the next occasion. So a single lost packet displaces nobody.
- The place goes to the replacement that answered last. It is then the first in the bucket and
  is asked immediately, because its answer may be long ago.
- A replacement drops out after just one unanswered request.
- Failed attempts count only for the address that was asked.

**New address**: If a known contact answers under another address, the node remembers that one
and asks the old one. If the old one answers, it stays, and the new one is forgotten. Only
after 3 failed attempts of the old one does the new one apply, ahead of every replacement, but
only if diversity still allows it then. Otherwise a participant that merely passes requests and
answers through could enter its own address for another node.

**Store of a server**: per target one entry, the one with the highest `seq`. For a `store` the
server checks in this order; the signature comes last because it costs the most:

| Check | Result |
|---|---|
| `exp` has passed | `expired` |
| `seq` more than 5 min or `exp` more than 26 h in the future | `future` |
| more than 7 of the server's own contacts are closer to the target than the server itself; from one /24 or /48 at most `perSubnet` count (since 0.134) | `far` |
| exactly this entry is already there | `known` |
| `seq` is not greater than the stored one | `old` |
| new target, but already 256 entries from this source (IPv4 address or IPv6 /64), or 10 000 in total and nobody makes room (see below) | `full` |
| signature or form wrong | `invalid` |
| otherwise | `ok`, stored |

- A higher `seq` replaces the entry even if the store is full. It continues to count for the
  source that stored it first.
- Expired entries are dropped on reading and once per minute, as are those whose `exp` lies
  more than 26 h ahead after the clock has jumped back.
- **Who makes room** (since 0.172): If the store is full, a new entry displaces one from the network
  with the most entries (IPv4 address or IPv6 /48), if that one has at least two more than the
  network of the new entry. It is the one with the earliest `exp`; on a tie the smaller key applies
  in each case. An entry is displaced only once the signature is right. Until 0.171 nobody displaced
  another: with 40 addresses someone could fill the store, and after that the server took nothing
  from anyone any more.
- A server does not pass entries on by itself; the owner publishes again.

### 2.3 DHT: UDP service (since 0.126)

With `dht` in `node.json` (11.4) the node opens a UDP port for the own DHT; without `dht` it
opens none and sends no packet. The service ends with the node. A request gets at most one
answer, there is no handshake, and no packet is repeated.

**Role**:
- A **server** answers requests, stores entries (2.2) and names itself in its requests. A
  **client** only asks: it answers nothing, does not name itself and stores nothing.
- `"mode": "auto"`: server as long as the reachability (12.2) is `public`, with
  `"scope": "lan"` always; otherwise client.
- If a server becomes a client, it no longer hands out the entries for others and forgets them
  only after 10 min (since 0.128). After a network change the reachability is briefly unknown
  (12.2), and after that it is mostly a server again. It keeps its contacts.

**Port and addresses**:
- The service listens on the same IPs as the addresses from `listen`, since 0.142 also those
  with WebSocket, since 0.167 also those for QUIC, on all of them with the same port number; if there is none, on all addresses
  of the machine. So a node that listens only on loopback stays there here too. Sockets for
  IPv6 accept only IPv6.
- `client` takes any port. `server` and `auto` take `dht.port`, with `null` the number of the
  first address for QUIC (since 0.167), otherwise that of the first TCP address (WebSocket does not
  count for this). `auto` keeps it in both roles, so that
  a change of role does not have to open or close a port.
- **Shared port** (since 0.167): If the node also listens for QUIC on the same IP and port number, both use
  the same socket (3.2). When the DHT ends, QUIC goes on there.
- If with `null` the port is not available for UDP, the node takes any one and reports this
  (`dhtPortTaken`, 11). This does happen: TCP and UDP have separate ports, and Windows blocks
  different ranges for the two. An explicitly set port that is not available is an error at
  startup.
- `"mode": "server"` without `dht.port` and without an address for TCP or QUIC in `listen` is an error at
  startup. `auto` then stays a client.

**Accepting requests** (only as a server). The node checks in this order; whatever fails gets
no answer. The vectors `vectors/dht-guard.json` define steps 2 to 5 exactly.

1. Packet and message are valid (2.1), that is, encrypted with the key of the network.
2. `t` deviates from the node's own clock by at most 60 s.
3. The packet has not been there before: the node remembers the nonce of every accepted request
   as long as its `t` lies in the time window.
4. Fewer than 50 requests have come from this source (IPv4 address or IPv6 /64) in this second.
   Answers to the node's own requests do not count.
5. Fewer than 100 000 nonces are remembered. If half of them are taken, one network (IPv4 address or
   IPv6 /48) may have at most 100 (since 0.172). Otherwise a few that ask a lot would silence the
   server for all others.

- After that the node answers, with a signature, to the address from which the request came. An
  answer is at most three times as large as the request (2.1). If the asking node names itself as a
  server and is new, it also gets a `ping`, together at most 3.6 times as large.
- `find_node` and `find_value` name the up to 8 contacts of the table that are closest to the
  target, the closest first, from one /24 or /48 at first only `perSubnet` (2.2). The asking
  node itself may be among them.
- From the 31st `store` of a source in one minute on, the result is `full`, without further
  checks. If the node stayed silent, the asking node would count that as a failed attempt.
- If the asking node names itself as a server, it is a candidate (2.2), under the address from
  which the packet came.

**Asking**:
- A request waits 2 s. Only an answer with the same `txid` from exactly the address to which it
  went counts. The first such answer decides: if the type, the expected peer ID or the
  signature does not match, the request counts as unanswered. This way every request costs at
  most one verification of a signature.
- Every valid answer counts as an answer in the sense of 2.2, not only the one to `ping`. Only
  `ping` names the TCP port; without it the known one stays.
- Contacts from answers are candidates and get a `ping`. Per node (ID and address) at most one
  `ping` is open, and the node sends at most 20 `ping` per second. Whatever goes beyond that
  waits until one is allowed again (since 0.136); at most 64 nodes wait, further ones are
  dropped. Otherwise two servers that start at the same time as many others would not know each
  other until the next search in their bucket, that is, for up to an hour.
- For destination addresses of a family on which the node does not listen there is no request;
  this does not count as a failed attempt.

**Robustness**: No packet and no error when reading or sending ends the service. When reading,
Windows reports that an earlier packet hit a closed port (10054) or that one was larger than
the buffer (10040); both concern only this packet. The buffer MUST be larger than 1232 bytes.
Limits and deadlines run by a clock that never jumps back; `t` and the times of the entries by
the system clock.

**Only verified contacts** (`"verify": true`, since 0.129). The default is `false`: then anyone
who has the `appKey` can become a contact. With `true` the node takes only contacts that have
shown it, over a direct connection, a token with the right to `node.dht.join`, recommended
`right_prefix("node.dht.")`. What is verified is the peer ID, not an address.
- **Effect**: Only verified nodes get into the table, into `dht.cache` and into answers to
  others. In a search (2.4) the node asks only them; it verifies a server named by another one
  first. Answers of unverified nodes do not count, nor does whom they name.
- **Still open** are asking and `store`: entries are signed (2.1), and clients are in no table.
- **Prerequisite**: Every node with `verify`, a client too, needs a token with the right, from
  a root that the others trust. `verify` belongs in all servers of a network: whoever has not
  switched it on does not offer the method and is not added by the others. It can still search
  and publish.
- **Course of a check**: Once a candidate has validly answered a `ping`, the node calls
  `node.dht.join` at it, over an open direct connection or a new one to the IP of the answer
  and to the TCP port in it, with its own identity and its own tokens (12.1). This way a
  connection goes only to an IP that has answered the node itself and that is allowed for other
  peers' addresses according to 2. A server without a TCP port cannot be verified. A connection
  made only for the check closes after 10 s without use.
- **Duration**: A node counts as verified until the last token that gives the peer this right
  expires, at most 24 h. If revocations, roots, their scopes or the rights of the groups
  change, the node checks before the next use; whoever then lacks the right is out immediately,
  also out of `dht.cache`. It does not depend on the connection: the node keeps the tokens for
  this in memory. In the last hour (with less than 2 h: in the second half) it verifies a
  contact of the table anew; until then the contact stays.
- **Order and limits** (exactly in `vectors/dht-check.json`), so that nobody can trigger a
  flood of connections with invented contacts: 4 checks at the same time, 3 of them for
  contacts that no search and no start is waiting for, and never two for the same source (IPv4
  address or IPv6 /64); 10 s per check. First come those that someone is waiting for, then
  those with the fewest failed checks of their source in the last hour. 64 wait; beyond that,
  the last one of the source that has the most is dropped. After a failed check a contact (peer
  ID with address) pauses for 1, 2, 4 … at most 60 min and gets no `ping` for that long either;
  if it shows its token itself in that time, the pause ends. Per IP these connections count
  separately, at most `dialsPerIp` per minute.

**`node.dht.join`** (ID 91, kind 0, `[]` → `null`, only with `verify`): Two nodes show each
other their right, with one call in each direction on the same connection.
1. The callee checks the caller as with every method (8.5). Without the right comes `403`,
   likewise over the local transport and over a relay. Arguments give `400`, `503` comes as
   long as the DHT is still starting, and without `verify` the method is missing (`404`).
2. With that, the caller counts as verified for it.
3. Before its response it calls `node.dht.join` itself on the same connection and waits for it
   at most 5 s. What comes out of that does not change its response. If it already has a call
   of its own open on this connection, it leaves this out: this way no loop arises, and two
   that check each other at the same time do not wait for each other.
4. It answers `null`. By then the caller has seen the call of the other side; otherwise it
   waits another 1 s.

### 2.4 DHT: searching, publishing, start contacts (since 0.128)

A node with `dht` does all of this by itself, as a server and as a client. The order and end of
a search, the times for publishing and the form of `dht.cache` are pure functions and exactly
defined with `vectors/dht-search.json`.

**Search** for a target. It finds 8 servers that are close to it:
- It starts with the up to 20 closest contacts of the node's own table. Every answer names
  further ones.
- **In play** are always the 8 closest known servers that have not failed. Those of them that
  have not been asked yet are asked, the closest first, with at most 3 open requests (α).
- **Diversity** (since 0.134): Among these 8, from one /24 (IPv4) or /48 (IPv6) in the scope
  `public` only the `perSubnet` closest come first (2.2, default 2). Further ones from the same
  network get their turn only after all others, that is, if there are not 8 otherwise. Of those
  in play, the first to be asked is the one from whose network this search has asked the fewest
  servers so far, then the closest. The same rule applies to the result, and thus also to who
  gets an entry. Otherwise someone with a single network, but many IDs close to the target,
  would get all 8 places. `perSubnet` 0 switches it off. The limit of this protection is the
  number of networks: with `perSubnet` 2, four foreign /24 are enough for all 8 places, also
  with several paths. Only `verify` helps against that (2.3).
- **Slow ones** (since 0.172): Whoever has not answered after 500 ms gives up its place, among the 3
  open requests and among the 8 in play. Its answer still counts until the 2 s are over. Otherwise a
  few invented servers close to the target that never answer would use up the whole time of the
  search.
- It ends when all in play have answered and no slow one is left among the 8 closest that have not
  failed: then none of them knows a closer one. An open request to a server that is no longer in
  play does not hold it up.
- Every server is asked at most once, under the address that the search heard first, and never
  the node itself. After 100 requests or 10 s it is over; then whatever is there by that time
  applies.
- At most 8 searches of the node itself run at the same time, further ones wait. The 10 s count
  from the start of the search.

**Separate paths** (`"paths"`, 1 to 4, default 1; since 0.129). With more than one path, every
search runs several times side by side, and no server is asked by two paths. An attacker that
one path meets thus does not divert the whole search:
- The contacts from the beginning go to the paths in turn, the closest first. After that every
  path knows only those that its own servers name. If a path names a server that another one
  has already asked, it skips it. It is the same server only with the same ID **and** address;
  otherwise an attacker could name a foreign server under a wrong address and thus take it away
  from the other paths.
- Every path has its own 8 servers, its own 3 open requests and its own end; each also counts
  diversity for itself. The 100 requests are divided equally (100, 50, 33, 25 per path), so
  that an endless path takes nothing away from the others. The 10 s apply to the whole search,
  and it counts as one of the 8.
- The result is the finds of all paths together. When searching, the entry with the highest
  `seq` applies; when publishing, `store` goes to all 8 of every path, that is, to up to 32
  servers.
- This helps against individual malicious servers on the way. Against many close to the target
  from several networks, a search with 3 paths still finds what honest servers already have,
  for 1 h at the longest. New entries then no longer reach them; only `verify` helps against
  that.

**Searching for a peer**:
- The node searches with `find_value` under the target of today (UTC), in the first hour of the
  day at the same time under that of yesterday. A server looks in its own store first.
- An entry counts only if it is valid according to 2.1. If it cannot be opened, the node skips it;
  the server has answered nevertheless (since 0.172). For the server sees only form and signature:
  a peer could otherwise store an unreadable entry under its own target and so throw honest
  servers out of the tables of all that look for it.
- The first valid record is enough to begin dialing (12.1). The search nevertheless continues
  to the end, because a closer server may have a newer one: the one with the highest `seq`
  applies, and its addresses join the running race (since 0.136). Once the connection is up,
  the node cancels the search.

**Publishing**. Every node deposits its record, a client too. For this it builds an entry,
searches with `find_node` for 8 servers close to the target and sends `store` to each of them:
- **When**: after the start, as soon as the first contact is there; after ¾ of the `ttl`, that
  is, every 45 min; and immediately when its addresses change (it compares them every 5 s).
- **Change of day**: From 23:00 UTC on, the entry for tomorrow also goes out, at a random time
  before midnight and never together with that of today. Otherwise a server that gets both
  would see that they belong to the same peer. If the addresses change after that, it goes out
  once more at a new random time.
- **Nobody took it**: new attempt after 1, 2, 4, 8, then every 10 min.
- **The network has grown**: If the table has at least twice as many contacts as at the last
  entry that a server took, it goes out once more, after 60 s at the earliest. If many nodes
  start at the same time, none of them knows the closest servers at the beginning, and
  otherwise the entries would lie with the wrong ones for 45 min.
- **Checking** (since 0.136): Servers keep entries only in memory and pass them on to nobody.
  If the 8 are replaced or restarted, nobody would otherwise find the node for up to 45 min.
  That is why it asks one of the servers that took the entry of today for it with `find_value`,
  every 4 to 6 min (random). If that one no longer has it or does not answer, the node
  immediately asks all the others. If fewer than half have it, it publishes again. No answer
  does not prove that the entry is missing; but publishing once too often does no harm.
  - **Earlier on a sign**: If one of these servers leaves any request unanswered, if it has a
    new address or if it is no longer a contact, the node checks within 10 s (random, because
    many notice the same thing at the same time), 60 s after publishing at the earliest. Every
    server counts only once.
  - **Gone several times**: If the entry is missing for the second time in a row when checking,
    both times double, then again each time, the checking up to at most 45 min (±20 %).
    Otherwise servers that throw it away would make the node publish constantly. Once it is
    still there, the short times apply again. If nobody takes it, only the waiting time from
    above applies.
- **Addresses** as in the record for `$lookup` (2), that is, only `public`, including those via
  relays; with `"scope": "lan"` additionally the node's own from the scope `lan`, without
  `fe80::/10`. Without such an address the node publishes nothing.
- A server also deposits its entry with itself if it is close enough itself (2.2, `far`). In a
  larger network, only 7 others then take it: the eighth counts the owner among the closer
  ones.
- If a node switches the DHT off, its entries expire by themselves, after at most 1 h (`ttl`).

**Start contacts**. A node without a contact asks with `ping`, always 8 at the same time, until
8 have answered:
1. the contacts from `dht.cache` (11.4), the most recent first;
2. those from `dht.bootstrap` in `node.json`. A DNS name can have several IPs, then all of
   them. Without a peer ID, whoever answers from there with a valid signature counts. If the
   node itself answers, that does not count.

- **Connected peers**: On every new connection that does not run via a relay or the local
  transport, the node asks `node.dht.info` if the other side offers it and the node's own table
  has fewer than 20 contacts. If the other side is a server, it gets a `ping` to the IP of the
  connection and the port named. This way a single connection is enough as an entry point.
- **After that** the node searches for its own ID. This way it gets to know its neighbors, and
  they get to know it if it is a server. Then it asks once for a random target in each bucket
  with contacts.
- **Few contacts** (since 0.131): If it has fewer than 8, it searches for its own ID once more,
  after 5, 10, 20, 40 … s, later every 60 min. At the first search the start contact was
  perhaps still alone itself. The node would not learn of this by itself: a server that has an
  entry searched for names no further servers. If the start contact then failed, the node would
  be cut off. In doing so it also asks the start contacts from `dht.cache` and `bootstrap` that
  are missing in its table (since 0.135).
- **Lost contacts** (since 0.135): Even with enough contacts it asks, every 60 min, the start
  contacts that are missing in its table, and then searches for its own ID. Otherwise two parts
  of a network would stay separated forever after a disruption, because each part names only
  its own nodes.
- **Nobody answers any more** (since 0.136): If 8 different contacts in a row have not answered
  (or all, if there are fewer) and nobody else in between either (with `verify`: nobody
  verified), the node asks the start contacts that are missing in its table; it resolves names
  anew for this. If one answers, the cause is not the node's own network: all contacts that
  have not answered in the process drop out (since 0.172 only they; those that the node has not
  asked stay), and the node begins as after the start, with publishing too. If none answers, the
  table stays as it is, and the node tries again after 5, 10, 20 … s, then every 10 min. Otherwise
  a quiet node whose servers have all been replaced would ask only dead addresses in its next
  searches, because each drops out only after 3 attempts.
- **Refreshing**: A bucket in which no search has fallen for 1 h gets a request (`find_node`,
  random target in it) to its first contact, that is, the one that has not answered for the
  longest time. This way dead contacts are noticed in full buckets too.
- **Without a contact** the node tries again after 5, 10, 20, 40, 80, 160, 320 s, then every 10
  min (until 0.131 after 1, 2, 4, 8 min), and immediately when a connected server answers. The
  beginning is short because in a network that starts all at once, the start contacts are often
  ready only a moment later.
- If a client becomes a server, it searches for its own ID once more, so that the others add
  it.

**`node.dht.info`** (ID 90, kind 0, `[]` → `[port, server]`): the UDP port of the DHT and
whether the node is currently a server. Every admitted peer may call it, without a right of its
own (12.2). Arguments give `400`; as long as the DHT is still starting, `503` comes; without
`dht` the method is missing (`404`).

**State** in `admin.status` (Appendix C, `dht`): `starting` as long as the first attempt is
running; `ready` with at least one contact; `alone` if nobody answers. It also looks like this
if the node's own clock is wrong by more than 60 s (2.3): the others then discard every
request. `published` is the number of other servers that took the last entry. `inbound` counts
the requests of the last hour from addresses that the node had not asked itself in the 5 min
before. If it stays at 0 on a server with contacts, its UDP port is probably blocked from
outside. `weak-key` (since 0.144) says, as with the Mainline DHT (2.5), that the `appKey` has
fewer than 20 characters: `k_dht` depends only on it, and whoever reads a packet along the way
can try out short keys at any speed, without asking a node.

### 2.5 Mainline DHT (since 0.142)

The Mainline DHT is the public network of BitTorrent (BEP 5). A node with `mainline` (11.4,
**off by default**, 13.2) deposits its addresses there, encrypted and under a key that changes
every day, and finds other peers of its network with only their peer ID. This needs no server
of one's own, only a reachable start contact. The node is **only a client** there: it asks,
answers nothing and stores nothing for others. It shares only the rules for table and search
with the own DHT (2.1–2.4); keys, UDP port and contacts are different ones, and each of the two
runs without the other. `vectors/mainline.json` checks the form and rules below.

**What strangers see**. Every node asked sees the IP of the asking node and a target that it
can do nothing with. Whoever stores an entry or happens to ask for it also sees the key of the
day, the time and, by the name `_alligator.`, that it is one of Alligator. Only those who know
the `appKey` **and** the peer ID can read peer ID and addresses; they thereby also see when the
node is running. Two days of the same peer are connected only by the IP from which the entries
come. If the `appKey` is short or public (e.g. part of an app), only the peer ID still
protects: the node warns with fewer than 20 characters (`weak-key` in `admin.status`); it
cannot know that a long one is public.

**Key** of the day `day` (days since 1970 in UTC), formed like `blind-key` in 2.1, but with a
different label. This way an entry here cannot be linked to one in the own DHT:

```
h_m    = clamp(BLAKE2s-256(key = k_net, "mainline blind" ‖ peer-id ‖ uint32be(day)))
m-key  = [h_m]·A                  ; A = Ed25519 key from the peer ID; sign as in 2.1
target = SHA-1(m-key)             ; 20 bytes
```

**Entry**: a mutable one according to BEP 44, without `salt` and `cas`.
- `k` = `m-key`, `seq` = time in microseconds, `sig` as with pkarr (2) with the key of the day.
- `v` = the packet of pkarr (2) with the name `_alligator.<z32(m-key)>`, in it the encrypted
  ticket with the same addresses as in the node's own record, that is, only `public`, including
  those via relays.
- **Fixed sizes**: A node fills the packet up to exactly 512 bytes, if it does not fit, to 995.
  For this it appends, under "Additional", a TXT entry with an empty name (class IN, TTL 0,
  only zero bytes, in character strings of at most 255 bytes) that readers skip. Otherwise the
  length would reveal which entries of two days belong together. 995 bytes are 999 with the
  length in front: BEP 44 requires `v` to have fewer than 1000. If the addresses do not fit
  into 995 bytes either, the node publishes nothing and does not search for it either until
  they change; `admin.status` says so (`too-large`). With at most 16 addresses this happens
  only with very long names.
- **Reading**, in this order, every error discards the entry: `k` is the expected `m-key`;
  signature; time (at most 5 min in the future); then DNS, TXT, decryption and ticket as with
  pkarr. The ticket MUST name the peer ID searched for. The packet may be 12 to 996 bytes long,
  filled up or not.

**Messages**: `ping` and `find_node` (BEP 5), `get` and `put` (BEP 44), over UDP and **only
over IPv4**, because the IPv6 half of the Mainline DHT is a network of its own. An entry may
contain IPv6 addresses. Without IPv4 the node stays `alone` there.
- Every request carries `ro: 1` (BEP 43): the node does not answer and belongs in no table. If
  a request comes nevertheless, it discards it.
- `put` additionally names `target` (the target), which BEP 44 does not have there: the library
  `mainline`, on which many nodes run, otherwise discards it without an answer. The others skip
  the field.
- **Own ID**: a new random one for every search and every `ping`, for `put` that of the search
  before. Otherwise the node could be recognized by it across network changes.
- An answer counts only from the IP asked and the port asked, with the same transaction ID (4
  random bytes) and within 1.5 s. If the ID of the node asked was known, it must name it.
- **Everything from this network is foreign**. Packets over 1500 bytes are discarded. When
  reading bencode, at most 8 levels apply, numbers of at most 16 digits up to ±(2^53 − 1), each
  in its only form, no duplicate key, nothing after the value; the order of the keys does not
  matter. From one answer at most 8 nodes count (`nodes`, 26 bytes each). A `token` is valid
  only with 1 to 128 bytes; another one is skipped, the rest of the answer counts. If it
  contains `v`, then `k` (32 bytes), `sig` (64) and `seq` (not negative) must be there. An
  answer that deviates from this otherwise counts as an error of the node asked, as does `y` =
  `e`.
- Contacts get into the table only with an answer of their own (rules from 2.2 with IDs of 20
  bytes), and only addresses from the scope `public` are asked. The node checks this before
  every single request, wherever the address comes from.

**Search**: as in 2.4 with one path, 3 open requests and the diversity per /24, but with at
most 200 requests and 15 s, at most 4 at the same time, and together at most 20 requests per
second go out. Further ones wait.
- **Searching for a peer**: `get` under the target of today, in the first hour of the day at
  the same time under that of yesterday. Whoever delivers an invalid entry counts as failed.
  The one with the highest `seq` applies. The first valid one is enough for dialing, every
  later one joins the running race (12.1).
- **Publishing**: first `get` on the node's own target, then `put` with the `token` of each of
  the up to 8 nodes found. `seq` is the time, but always higher than any of the node's own that
  turns up in the process; this way the new entry also wins after a restart with a wrong clock.
  This happens after the start, with new addresses and every 60 min; with the change of day and
  the waiting times after a failure as in 2.4. Nodes there keep an entry for about 2 h.
- **Not checked**: Unlike in 2.4, the node does not check in between whether its entry is still
  there. The 8 nodes belong to strangers and do not fail together, they keep it twice as long
  as it needs until the next time, and every publishing begins with the search for it anyway.

**Start contacts**: first those from `mainline.cache` (11.4), then, if 8 have not answered yet,
those from `mainline.bootstrap`. Only for this does the node ask DNS questions, for all names
at the same time and with a deadline of 5 s; from the answers it takes the IPv4 addresses. If
nobody answers, it tries again after 5, 10, 20 … s, then every 10 min. If a whole search stays
without any answer, it empties its table and begins from the start. If there was no search for
60 min, it searches for a random target, so that the contacts stay fresh.

**Only on this machine**: If the node listens only on loopback, that happens here too; all
addresses from `listen` count, including those with WebSocket. It then asks no DNS questions,
asks only loopback addresses, even if `bootstrap`, `mainline.cache` or an answer names others,
and publishes everything from `announce`.

**State** in `admin.status` (Appendix C, `mainline-status`): `starting`, `ready` and `alone` as
in 2.4; `published` is the number of nodes that took the last entry, `too-large` says that the
node's own addresses fit into no entry. If UDP to the outside is blocked, it says `alone`
there, everything else keeps running.

### 2.6 Renewing the `appKey` (since 0.154)

The `appKey` is the same for all nodes of a network: whoever has it finds the nodes (2) and gets
through the handshake (4). If someone leaves or loses their device, the network gets a new one.
Whoever has left may call nothing any more even before that, as soon as their token is revoked
(8.8); with the new `appKey` they also no longer find the nodes and no longer see when they are
running.

A **renewal** is a signed note. It names the keys of the network only by their ID and says from
when on which one applies and who is excluded. The keys themselves are never in it, they travel
next to it.

```
key-id = BLAKE2s-256(key = "alligator/2 key id", UTF-8(appKey))[0..16]
who    = BLAKE2s-256(key = "alligator/2 out", peer-id or root-id)[0..16]

payload = [signer, at, [+ [key-id, seq, from]], [* [who, at, how: 0..2]]]     (Appendix C)
```

- **`signer`** is a root ID or a peer ID. It is signed like a revocation (8.8), with
  `external_aad = "alligator/2 renew"`: a root of profile `pq` with both signatures (`COSE_Sign`),
  all others, also a peer of profile `pq`, with Ed25519 (`COSE_Sign1`). If a token travels with it
  (below), it belongs to the signature: `external_aad = "alligator/2 renew" ‖ CBOR(token-bundle)`.
  Otherwise somebody on the way could replace it with a limited one, and the renewal would no longer
  count there.
- **`at`** is the time of the signature (Unix time in ms), but higher than any that the signer
  already knows, including those of the exclusions from dropped notes (below).
- **Keys**: 1 to 16, the newest first (by `seq`, then by `key-id`), none twice. `seq` is the time
  at which the key was created, `from` the one from which it applies: `seq ≤ at` and
  `seq ≤ from ≤ seq + 30 days`. The first key of a network has 0 for both.
- **Excluded**: at most 1000, ascending by `who`, none twice, each with the time (`≤ at`). `how` is 0
  for readmitted, 1 for excluded and only copied, 2 for excluded, and the signer has once said so itself
  (since 0.156). Only a hash is there: whoever does not already know
  the peer ID does not learn who has left.
- The note MUST be encoded deterministically, on the outside too. Everything else is invalid. A
  node passes it on as `[note, token / null, root-pq-key / null]`, so that the receiver can check it
  on its own: with the token that gives the signer the right, and the ML-DSA key of a root of
  profile `pq` (8.11). A token with such a root or an ML-DSA key with any other signer is invalid:
  nobody checks that, and the node would pass it on unchecked.

**Renewing a key** means: 16 random bytes in base32 (11), `seq = at`, `from` 7 days later, after a
theft 1 hour later. In addition all keys that still apply, and all who are excluded. This way the newest note alone says which keys
apply and who is excluded, even if a node has missed several. The same state can be signed once more with a new `at`, e.g. before
the token of the signer expires.
- **A readmission** is written into new notes only by the one who has said it itself (since 0.156); all others leave it out.
  A copy would count longer than the word of the one it comes from: if a thief had readmitted itself in advance and an honest node had
  copied that, the exclusion that follows would have no effect.
- **Whoever signs** readmits itself, in case someone has excluded it.
- **Too many keys**: the oldest are dropped, but never the one in use: whoever gets only this renewal would switch at once otherwise.
- **Too many entries** (since 0.156): first what is changing now, then the exclusions, last the own readmissions. The exclusions go in
  turn: of everyone on whose word some are here (below) the first one, then of everyone the second one and so on. For each of them the signers' own words come
  first (`how` 2), then the copied ones, both with the latest first. Otherwise a thief could push out those of the others with 1000 invented exclusions.
- **Too many at once**: more than 1000 changes, the own readmission included, are not possible.
- **A wrong clock** (since 0.164): Every note is later than all that the ring knows. If the last one lies more than 5 min in the future, nobody would accept the next one.
  Then the node does not renew and does not sign once more either until that time is reached; `admin.key.status` names it (`future`, 11.1).

**The key ring** of a node is the `appKey` from its settings together with all renewals that it has
accepted. It combines them: for the same `key-id` the highest pair of `seq` and `from` applies. Excluded is whom someone has
excluded and nobody has readmitted after that; with the same time the exclusion applies. An entry counts as long as it is less than 365 days older
than the newest renewal. The result does not depend on the order in which they came, as long as nobody is excluded who has signed one. If
two parts of a network were separated and both have renewed, the newer key applies everywhere afterwards, and the
exclusions of both sides apply together. At any point in
time:

- **active** is the newest key whose `from` has been reached. With it the node dials, announces
  itself, searches and invites.
- **accepted** in the handshake is every key that it has, also the coming one already, and a replaced
  one until 90 days after the `from` of the next newer one. After that it fails like any wrong one (4). The 90 days count at the earliest from the
  moment when the node got the newer one by its own clock (since 0.164): otherwise someone with a wrong clock would take the old one away from everyone at once.

A key named that the node does not have replaces no other one there. A key that no note names no longer applies as soon as there is a note.
An exception (since 0.164): if with a note the active key is dropped too and no other note names one that applies already, the previous one stays active until there is
such a one again. So the node never falls back to a key that was replaced long ago and that nobody else accepts any more.

**Accepting** in this order; the first error applies:

| Result | when |
|---|---|
| `invalid` | form or signature wrong |
| `time` | `at` more than 5 min in the future (as for the address record, 2) |
| `signer` | the signer may not renew here |
| `network` | the node has none of the keys named: a different network, even if the same root administers it |
| `key` | the newest key named is not included |
| `ok` | the ring says something different afterwards than before, even if only something was dropped |
| `known` | nothing new |

Of the keys sent along, only those count whose `key-id` is in the note. The node drops a note that
says nothing that newer ones of the same signer do not say too. What only another one repeats stays: that one could
be excluded later. It keeps at most 16. If there are more, the one on whose word the most are here gives one up: the last one that passed them on (the first in the
`renewal-path`, below), or without a path the signer. Of that one's notes it is again the next one in the path with the most, and so on down to the signer, then first one that
only repeats others, then the oldest. Otherwise a thief could push out those of the others with 16 renewals. Counting by signer is not enough: whoever may pass notes
on can invent any number of signers.

**Whose word counts** (since 0.156): Whoever is excluded has no say any more, not in retrospect either, no matter what time its notes name. Otherwise
a thief could readmit itself in advance, with a time up to 5 min in the future. With every new note the node works it out again:
1. All notes count that rest on nobody whom anyone has ever excluded. A note rests on its signer and on those in its `renewal-path` (below).
2. In addition all whose excluded ones have been readmitted later by a note that counts already; this until no more are added. So two thieves who
   readmit each other both do not count.
3. The node removes the others, with their readmissions and the keys that no other one names. Only the new one stays in any case, so that the ring is never empty.

The notes of the node itself (peer ID, own root, invitation root) or those of the roots without a scope in its settings (8.12) always count.

**An exclusion never gets lost** (since 0.156), no matter who has said it and what becomes of that one's note: if a note is dropped, the node remembers whom
it has excluded, and on whose word (the first in the `renewal-path`, otherwise the signer), unless another note on the word of that one still says so. For each of them it is at most 1000: first the signers' own words, then those from the note dropped
last, then the latest. All together it is at most 16,000; if there are more, everyone may keep equally many. So whoever has said little loses nothing. The next
renewal names them again. So nobody comes back because someone else is excluded: neither whom that one had excluded, nor whom it had
readmitted. This also holds for exclusions that a thief has said; they apply until someone lifts them. In doubt someone is out, not in. Only
exclusions of those whose notes always count are not remembered.

**Using** (since 0.155): Until the switch, not everyone knows the new key yet, and after it some still do not.
- **Handshake** (4): The responder tries the keys that it accepts. In message 1 the `appKey` goes only into `h`, not
  into the key of the AEAD. `es` is the same for all, per further key it computes only hashes and checks 48 bytes. If none
  fits, the handshake fails as always.
- **Dialing**: with the active one. If the other side closes without answering, it perhaps does not know it yet: then
  the initiator tries up to 2 older ones that it still accepts, together within the same deadline (4). Hole punching (12.4)
  takes only the active one; otherwise the connection stays at the relay.
- **Excluded**: If HELLO_I names an excluded peer ID, the handshake fails as with a wrong key, even
  with the right one and already before the switch. The node does not dial them either (`excluded`). It closes open
  connections to them as soon as it learns of the exclusion.
- **With a replaced key**: If a connection was established with a key older than the active one, its peer is never a guest
  of a relay (12.3), and even in open mode the closed one applies to it (8.10). With a valid token it may do
  what it may always do: this is how a device comes back that was off for a long time. What counts is what the node knows at this point in time:
  whoever does not know a newer one itself treats nobody this way.
- **mDNS** (2): A node answers under the active one, 5 min before and after the switch under both, because clocks differ.
  It asks only with the active one.
- **pkarr** (2): It publishes under the active one, from 1 h before the switch also under the next one, and immediately when one
  is added. It searches under the active one, and only if there is nothing there, under up to 2 older ones that it still accepts.
- **Own DHT** (2.1–2.4): `k_dht` and the node IDs depend on the key, so each one has its own table. From 1 h before
  to 5 min after the switch the node takes part in both, on the same UDP port: a packet belongs to the one with which
  it can be opened. During this time it still searches only under the active one and states only the state of that one.
  The contacts of the old table are the start contacts of the new one. A token shown (`verify`) counts for both,
  `dht.cache` holds only the contacts of the active one. Entries under the old one expire after their `ttl`.
- **Mainline DHT** (2.5): As with pkarr, it publishes under both from 1 h before the switch, after that only under the new one, and
  searches only under the active one. The last old entry disappears after about 2 h.
- **Whoever has missed the switch** no longer finds anyone in either of the two DHTs. It reaches the others only via
  addresses that it knows, or they reach it via pkarr.
- **Invitations** (2) name the active one. Whoever accepts one recognizes every key that it accepts itself as its network.

**The file `renewals.key`** is next to `node.json` and readable only for the user of the node, because the keys
are in it (under Unix `0600`; under Windows the rights of the folder apply). Content `[2, key-id of the appKey from the settings, renewals with their renewal-path, keys and since when the node has had them, exclusions from dropped ones, the previous active key or null]` (Appendix C, like this since 0.164), written via a
temporary file with a name of its own and renaming, because node, command and app can write at the same time. The `appKey` in the settings stays as it is. If the file is missing, there was no
renewal. If it is broken, the node does not start: otherwise it would announce itself again under a key that
excluded ones have too. A copy from another node helps only if that node began with the same `appKey` or a renewal in the copy names it. If someone has exchanged the `appKey` in the settings by hand for one that no
renewal names, that is a different network, and nothing in the file counts.

A running node (since 0.155) checks every 10 s whether a different file is there and adopts from it what it does not
know yet; whoever may write it is believed as at startup. If file and node exclude each other, the file applies: the node starts from it and adds what it knows itself, but no exclusion of those on whom the notes of the file rest. So it is enough to put a new one next to `node.json`, without a restart.
If something that it already knows is missing in it, it writes it anew, but never without having read a changed one first. It skips a broken one and keeps running with what it has;
it replaces it only if it is still the same the next time it checks, because perhaps somebody is just copying it. It writes a deleted one again if it
knows renewals (since 0.164): without the file it would begin with the first key at the next start. If it
cannot read or write the file at that moment (e.g. because under Windows another program has it open), it tries again then. Until
then new things stay in memory, with a Secret in Kubernetes for good.

**Handover** (since 0.156): Renewals go over existing connections from node to node, with one call for both
directions: `node.key.sync` (ID 94, kind 3).

```
renewal-id = BLAKE2s-256(key = "alligator/2 renewal id", note)[0..16]

A                                                B
│── CALL node.key.sync [[* renewal-id]] ────────▶│   what A has; if both have the same: result null, done
│◀── [* renewal-id] ─────────────────────────────│   what B does not know of it
│── [renewal-entry, [* appKey], path] … ────────▶│   only if B may have the keys; then end of the input
│◀── [renewal-entry, [* appKey], path] … ────────│   what A did not name, or ERROR 403
```

- **Who asks**: Whoever has dialed a connection, as soon as one of the two sides has a renewal (bit 5 in the HELLO, 4). If a node learns
  something new, it immediately asks all connected peers, except the one from which it has it. It asks only those that set bit 4. Whoever was
  dialed and got its first renewal only after its HELLO asks itself, with the first message of the other side (since 0.165):
  that one knows nothing of it. In a network that has never renewed, nothing goes over the wire for this.
- **Who gets the keys** is decided by each side for itself and at that moment. Never whoever is excluded or reported
  as lost (2). Otherwise only:
  - whoever has shown a token that is valid **now**, no matter for what. That it is admitted (8.10) is not enough: it stays
    admitted even if its token has meanwhile expired or been revoked. If the token is valid only for certain methods, the node MUST
    offer one of them. A cache for decisions (8.5) does not count here. That can be many questions at once:
    together, checks that take too long may not last longer in this than in one window of 9.2, and every token of the peer gets
    the same share of it (since 0.164). So a slow token neither holds up the node nor hides a good one;
  - own devices and inviting nodes with their devices (2). If the list of the own devices cannot be read (`invites/devices`, 11.4), anybody could
    be a lost one: then nobody gets them. If the inviting node is excluded, its other devices are strangers too (since 0.164): what is meant is the
    person, not the one device. But if one of these devices or the root of its invitations itself has excluded it, it is only a lost device, and the others still count;
  - whoever the node's own `node.json` names: in `peers`, `connect.keep` or as a relay in `relay.use`. This way a client gives the key to
    its server, which shows it no token.

  In case of doubt it does not get them.
- **Whose renewal counts** (result `signer` above): Whoever is excluded or reported as lost may not renew, no matter
  what time their note names, unless it is a root without a scope from the node's own settings. Otherwise it depends on whether the node, besides its own key, has a root without a scope (8.12):
  - **With such a root**, e.g. a service: only this root, or a peer with a token from it that now gives it the right `node.key.renew`.
    There is no method of this name. `right_prefix("node.")` and `right_prefix("")` contain it.
  - **Without**, e.g. the node of a person: the node itself and its own devices, with peer ID, own root or the root of their invitations.
    In addition the node **through which it came into the network** (below), and that node's devices, likewise with the root of the invitation, as long as that node is not excluded (as above). It is also enough if
    one of them hands over the renewal: then it has checked it itself, and the renewal counts on its word (next item). But if the renewal excludes the node itself or one of its
    devices that are not lost, it counts only with the signature of the node or of one of its devices: nobody else takes away someone's own devices.
    If a node has neither a root nor an invitation, it accepts nothing; there only the file helps.
- **On whose word** (`renewal-path`): If the node does not know the signer itself, it notes who handed the renewal over, as a hash like `who`, and
  after that what this one already sent along as `path`. This is how it passes it on. If one of them is excluded, the renewal goes (above), also at nodes that have never seen the
  thief but got it from an honest one. If an excluded or lost one is already in it, or if there would be more than 16, the node does not accept it (`signer`).
  If it knows the signer itself, the `path` is empty, no matter what came along.
- **What a node names and hands over**: everything it keeps. It leaves out only what others would refuse because the signer no longer counts by now (e.g. its token has expired),
  if the rest names the same keys and exclusions. So if the token of whoever has readmitted someone has expired, a node that hears of it only after that
  learns only of the exclusion. The root of the network (`alligator network renew`, 11.1) has no token that expires.
- **Through whom a node came into the network**: through the first one whose invitation it accepted, as long as it does not yet have an own device itself and
  nobody has yet redeemed an invitation from it. It notes this in `held/<token-ref>.from` (line `key`, 11.4) and, in `renewals.todo`,
  whether it is a **guest**: it is one if the invitation was not for an own device or bit 3 (`guest`, 2) is set. Whoever founded the
  network is never a guest and follows nobody, even if it later accepts invitations from its guests. Otherwise two nodes that
  invite each other could take away each other's devices.
  Since 0.163 (PLANUNG GS84) it writes both down. `founder` in `renewals.todo`: as soon as someone redeems an invitation from it or it has an own device.
  The data records from which one could see this go away with revocation, erasure and expiry. A guest stays a guest, and whoever is `founder` never becomes a guest.
  The line `guest` in `.from`: it came into the network as a guest through this invitation.
  At startup and before accepting, it reads from its tokens what is not settled yet: with `guest`, or with `key` from a node that is not an own device, it is a guest.
  Otherwise it is `founder` if it has own devices, has accepted an invitation or someone has redeemed with it. After that every `.from` of an invitation has the line `settled`.
  A token that is only bound to a node (`.from` without `.root`, 11.4) is not an invitation and says nothing about this.
  Only in a folder from before 0.156 does it guess, that is, without `renewals.todo` and without a `.from` with `key` or `settled`: it came into the network through the first one whose invitation it accepted
  and that is neither an own device nor has redeemed with it, if nobody had redeemed with it before that. If it accepts two invitations at the same time, only the one that is finished first counts.
  If the list of its own devices cannot be read, it accepts none (`500`).
  Right after accepting it asks on this connection.
- **If the inviter is gone** (since 0.166, PLANUNG NS5): Whoever is excluded does not take their guests with them. But the guests believe this of nobody by themselves: otherwise anyone could tell
  a guest that its inviter is gone and take the inviter's place. That is why a node follows a new inviter instead of the previous one in two cases:
  1. The previous one no longer counts: the token through which the node follows it has expired, or the node knows itself that it is excluded (and not only a lost
     device). Then the next invitation that the node accepts counts like the first one.
  2. The human says so when accepting: `follow` in `admin.invites.accept` (11.1), `alligator invite accept … --follow`. This is the way for a guest that learns nothing of the
     exclusion. Whoever is `founder` follows nobody this way either: `ERROR 400` `this node renews the network key itself, it follows nobody`.

  After that it follows only the new one and its devices: for the tokens of the others, the lines `key` and `guest` are dropped from `.from`; the tokens themselves stay. In both cases
  the node may already lack the valid key. If the invitation names one in `net` that it does not know, it dials A nevertheless: the handshake succeeds with the key that it has, as long as A still
  accepts this one (90 days after the switch), and it gets the new one right after that. If it does not succeed, it says `ERROR 400` `invitation for another network` as usual.
- **Without admission**: A server often has no token to show to its client. That is why a peer that the node itself has dialed may
  call `node.key.sync` without being admitted (8.10). All others only after that, as with `node.nat.*` without a right of their own.
- **Callers without a node**, e.g. the command with a target over the network (11.1): If the target sets bits 4 and 5, they MAY ask in the same way.
  They name what they know, give nothing and believe the target what it hands over. That is why they use these keys only for this target. A web
  page gets the `appKey` with the page: its server hands out the one that applies at the moment.
- **Checking**: An item with a wrong form, a wrong signature or more items than requested end the call with `ERROR 400`; what came before
  stays. The receiver skips what it does not accept for another reason. It passes on only what it has accepted itself.
- **Limits** (9.2): 16 IDs, 30 s per call, 10 calls per connection and minute. If a comparison does not succeed, the node tries it again after
  10 min, as long as the connection exists; after `403`, or if it was not allowed to give anything itself, after 1 h. It also asks once
  more if it did not accept a renewal with `time` (after 10 min) or `signer` (after 1 h): one of the clocks is wrong, or it does not know the signer yet. If it has learned something new meanwhile, at once.

**Renewing by itself** (since 0.156). Whether a node does this is its role:

| Role | who | renews |
|---|---|---|
| `leads` | with a root without a scope: whoever has a token from it that gives it `node.key.renew`. Otherwise: whoever runs with `invite` and is not a guest | yes, signed with the peer ID and this token or with the invitation root |
| `right` | with such a root, but without such a token | no |
| `follows` | guest | no, the node through which it came into the network does that |
| `alone` | without `invite` | no, nobody would follow it |

- **Lost device** (2): Where it is reported, the node renews immediately and excludes the peer ID and the invitation root of the device; the new
  key applies after 1 hour. The other own devices wait to see whether they hear of it, and otherwise do it themselves, after a random part of 10 min.
  If someone who did not know of the loss readmits the device later, the node excludes it once more. If it cannot read the list of its devices (`invites/devices`, 11.4),
  it does not renew, but makes up for it as soon as that works again.
- **An exclusion names a device, not a person.** That is why the answer of `admin.key.renew` names in `also` which other devices of the same owner the node knows from
  its invitations and which are not excluded yet (since 0.164). The app asks whether they should go too.
- **By hand** with `admin.key.renew` (11.1). With `later`, at most one new key in 7 days: if the exclusion comes earlier, it waits in `renewals.todo`,
  and the node then renews once for all that are waiting (plus a random part of 1 h). Whoever has meanwhile redeemed an invitation that has existed only since then
  (since 0.163; they perhaps knew an older one already, and it is closed, 2) or is already excluded no longer waits. If the renewal fails, nobody waits either:
  the caller has heard an error.
- **Order of writing** (since 0.164): first `renewals.key`, then `renewals.todo`. If someone is in there as excluded of whom the ring knows nothing, e.g. because
  `renewals.key` is missing, they wait again; on the last of their 365 days no longer.
- **Not too often**: If more than 14 new keys are still to come, the node refuses `admin.key.renew` (`429`): a renewal has no room for more. With `later`, an exclusion waits in `renewals.todo` instead. Whoever
  is to be excluded at once, and what the node does by itself, never waits for that. Otherwise a thief could use many renewals to delay being excluded.
- **Revocation is not exclusion**: If a peer loses a token, it may still have one at another node. A peer is excluded only explicitly
  or with a lost device. Whoever is excluded does not come back through an invitation that they know (since 0.163, 2).
- **Two at the same time**: If a renewal that names the newest key does not know a valid exclusion of the ring, the excluded one has perhaps received this
  key. Then a node renews once more, after a random part of 1 h, for a key after a theft of 10 min. If it hears
  before that of one that names everything, it leaves it. In a full one (1000 entries) something is always missing: there it is a reason only if a new renewal would name the
  exclusion and the signer did not know it: no renewal in the ring names it, or one whose own newest key the full one does not name.
- **Own devices come back**: With every renewal the node readmits itself and its devices that are not lost, in case someone has excluded them,
  e.g. a thief with one of the devices. Whomever someone names explicitly with `back` is always readmitted, even if only others know of an exclusion.
- **Excluded itself**: In a network with a root without a scope, nothing the node signs counts then. It does not renew by itself and refuses `admin.key.renew`
  (`400`): another one or the root has to readmit it.
- **Signing once more**: The node looks 7 days ahead. If no note that names everything counts then, e.g. because the token of the signer expires or the signer itself is
  excluded, a node with the role `leads` signs the same state with a new `at`, unless an exclusion is still missing: then it renews anyway. The random part here is up to 1 day. This way even a node that was away for a long time can check the note.
- When it checks the file (every 10 s), the node also checks whether any of this is due. Otherwise there is no renewal of its own accord, and no fixed intervals either.

What this does not prevent: whoever has the new key can pass it on. And whoever steals a device can do with it everything that its owner
could, including excluding the other devices, until the loss is reported. After that this device no longer counts anywhere the report has arrived.
But if the thief has first excluded all other devices of the owner at a node, their report does not count there. With own devices it helps to report the loss on each of them.
A guest that the thief reached first has to start anew: without its old `renewals.key`, with a new invitation.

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
  A proxy mostly sets only one of the two and passes the other one on as the client wrote it. If
  both are there, they therefore count only if they name the same address (since 0.171).
  Otherwise, or if there is no IP in them, the address of the proxy counts. Whoever runs a proxy
  SHOULD have it remove the header that it does not set.
  The client's port is then unknown: `address` in `admin.peers` is only the IP (since
  0.91).
  Such connections count towards the limits from 9.2 only from the request head on, all
  others from the TCP accept on (since 0.89).
  `node.nat.observed` then answers `null` (12.2).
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
    not to hole punching and dial-back (12.2).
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

### 3.2 QUIC

Since 0.159 (PLANUNG, section “QU4”). QUIC (RFC 9000, 9001, 9002) is a transport over UDP: when a packet
is lost, only the streams whose data was in it wait. Nodes in Go and Rust use it since 0.167: they listen on
every address from `listen` that ends with `/udp/<port>/quic-v1` (11.4), and dial such addresses (12.1).
TypeScript has no QUIC: a node in it skips them when dialing. It does not start if one is in `listen` or
`announce`, or if a relay in `relay.use` has no other address (error `config`). Since 0.168 the check of the
reachability, port mapping (12.2) and hole punching (12.4) also work over QUIC. A node says in the HELLO that
it can do QUIC (4, bit 6). Since 0.169 the command `alligator` and the app also dial over QUIC when they call a
node, with the same race (12.1) and from a port of their own.

- **Next to TCP** (since 0.167): Some networks do not let UDP through, and not every node has QUIC. So whoever
  listens for QUIC SHOULD also offer an address for TCP; otherwise the command warns at the start. UDP that
  does not get through is not an error: TCP wins.

- **Name:** QUIC version 1 with ALPN `alligator/2`. Without this name the listening side MUST refuse.
- **TLS is only a shell.** QUIC does not go without it, but nothing relies on it (5.5): TLS 1.3 with
  `X25519` in **both** profiles, because `pq` comes from Noise. The listening side shows a certificate that
  says nothing: ECDSA P-256, new with every start, signed by itself, serial number 1, no name, valid
  from 2000-01-01 to 9999-12-31. The dialing side MUST NOT check it and sends neither one of its own nor
  a server name (SNI). Sessions are not resumed, so there is no 0-RTT either.
- **Handshake:** The dialing side opens the first stream (ID 0, in both directions). Section 4 runs on it
  unchanged as on a byte stream (3), with the same prologue. After that every stream has its own keys
  according to 5.5, the first one too. It stays open; when it ends, the connection ends (6.6).
- **Further streams** are opened by both sides after the handshake, one for each call (5.6), always in both directions. If the
  dialing side opens a second one before the handshake is complete, the listening side ends the
  connection. Streams in only one direction are not allowed (limit 0).
- **Refusing:** If the handshake fails, the connection ends with error code 0, without a reason (5.1).
- **Liveness:** a sign of life every 20 s; after 60 s without a packet the connection has ended (5).
- **Half-open connections:** Over UDP the sender can be forged. From 16 connections whose QUIC handshake is
  still running, a new one MUST first show that its address is its own (`Retry`, RFC 9000 8.1). There
  are never more than 64 (9.2).
- **One port:** Listening, dialing and the own DHT (2.1) SHOULD share one UDP port. The first byte tells
  them apart: if its top two bits are 0, the packet belongs to the DHT, otherwise to QUIC (RFC 9000 17).
  Of the packets of a DHT that still chooses these bits at random (before 0.157), only about a quarter
  arrive at such a port.
- **From which port** (since 0.167): A node dials from a port it listens on if that one reaches the target:
  the family is right, and it is bound to all addresses, to that of the target or to the one the system would
  take for this target. Otherwise it opens one of its own per family when it first needs it, and keeps it.
- **Proxy** (since 0.167): An HTTP proxy (3.1) takes only TCP. If a proxy applies to a target, the node does not
  dial it over QUIC: it would see the address that the proxy is there to hide.
- **After a restart** (since 0.167) a node SHOULD tell a peer that still sends over an old connection that this one
  no longer exists (stateless reset, RFC 9000 10.3); otherwise it notices only after 60 s. For this the node
  needs the same key every time, which only it knows. The libraries take
  `BLAKE2s-256(key = seed, "alligator/2 quic reset")`.
- **New address with an open connection** (since 0.168): If the side that has dialed gets another address (Wi-Fi
  instead of mobile), or if its router gives it another port, the connection goes on (connection migration,
  RFC 9000 9). The listening side SHOULD allow that. It MAY refuse if the new address has another reach than the old
  one (private instead of public or the other way round, RFC 9000 21.5.6); nodes in Rust do. It MAY also limit how many
  addresses a connection can have one after another (five in Rust). Then the connection ends after 60 s without an
  answer, and it has to be established anew as over TCP. The side that was dialed cannot change its address. That there
  is no network for a moment and a packet cannot leave MUST NOT end a connection. What the connection manager
  makes of this is in 12.1 ("Network change").
- **Limits** (since 0.167): In 9.2, connections over QUIC count together with those over TCP and WebSocket.
- **Metadata level 2** (5.3) does not exist over QUIC: the node then does not dial over it, and an address for it
  in `listen` is an error (`conflict`). QUIC sends packets of its own between those at the fixed interval.
- **Windows:** 4 MB per stream and 8 MB per connection (9.2), at most 256 open streams of the other side.

## 4. Handshake (Noise IK)

```
Prologue : "alligator/2" ‖ 0x00 ‖ UTF-8(profile) ‖ 0x00 ‖ UTF-8(appKey)

  <- s                          (initiator knows the peer ID of the target)
  ...
  -> e, es, s, ss   + HELLO_I   (1st message)
  <- e, ee, se      + HELLO_R   (2nd message)
```

As a sequence up to the first call:

```
Initiator                                  Responder
HELLO_I e, es, s, ss     ──────────▶  (checks the peer ID)
                         ◀──────────  HELLO_R e, ee, se   (connection is up after 1 round trip)
CALL [1,5,8,["hi"]]      ──────────▶  (only now knows that the initiator is live)
                         ◀──────────  DONE [3,5,"hi"]
```

- The `appKey` separates networks from each other. A wrong `appKey` or a different profile
  already makes the first message fail. If it is renewed, several apply for some time (2.6).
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
  handshake fails; until level 2 is implemented, a node SHOULD NOT offer it. **Bit 2** (since
  0.120) applies only in `HELLO_I` and without a counterpart in `HELLO_R`: the initiator only
  asks a question (e.g. the probe in 12.4) and closes again; the connection does not take part
  in the selection in 5.2. Whoever does not know the bit treats it like any other connection.
  **Bit 3** (since 0.125) says in `HELLO_I` and `HELLO_R`, likewise without a counterpart: this
  node is a relay with guests (12.3).
  **Bit 4** (since 0.156) says in `HELLO_I` and `HELLO_R`: this node answers `node.key.sync`
  (2.6) under exactly the ID 94. **Bit 5**, only with bit 4: it already has renewals. The bits
  are encrypted; from the value 24 on, that is, with bit 5 or with bits 3 and 4 together, the
  HELLO becomes one byte longer, also from metadata level 1 on, because `pad` does not even that
  out. At most, whoever listens sees from it that the network has renewed its key before.
  **Bit 6** (since 0.168) says in `HELLO_I` and `HELLO_R`: this node dials over QUIC, too (3.2), and understands
  addresses for it in `node.nat.punch` (12.4) and `node.nat.dialback` (12.2). It does not set it with
  `"connect": {"quic": false}` nor at metadata level 2. With it, too, the HELLO is one byte longer; whoever reads
  along sees from that at most that the node can do QUIC.
  Further bits are not defined. The protocol version itself is in the prologue: A different
  version already fails at the 1st message.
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
- **Uniform failure**: If a handshake fails at the responder, for whatever reason (wrong `appKey`,
  wrong profile, wrong peer ID, invalid key, excluded, limit reached, length 0, deadline expired),
  it MUST close the connection without a response, after a random delay between 0 and 1 s. It no
  longer reads what still arrives in this time. This way nobody without the `appKey` can test
  which peer ID is behind an address, and the reasons cannot be distinguished.
- The payload of the 1st message is encrypted only against the responder's static key
  (no forward secrecy for it) and can be sent repeatedly (replay). It therefore contains only
  public data. Whoever repeats it cannot decrypt the response without the private key and can
  therefore never send a valid transport message.
- Because of these replays, the responder only knows after the **first valid
  transport message of the initiator** that the initiator is actually live (Noise:
  destination property 4 for message 2, 5 only after that). Until then the responder SHOULD
  NOT send any `CALL`s or `NOTIFY`s of its own; a call by the application SHOULD wait until
  then instead of failing. This costs practically nothing, because the responder only
  fetches tokens at the initiator's first `CALL` anyway.
- **Only then does the connection count** (since 0.165): Until this message it is a running
  handshake at the responder, with the same deadline and the same limit (9.2), and does not count
  towards the connections of the peer. Otherwise someone who has recorded a message 1 could take
  all slots away from the real peer and make it appear connected. When the message arrives, the
  responder checks once more whether the peer is excluded (2.6) or above its limit (9.2); only
  after that does the application learn of the connection.
- **The initiator reports in** (since 0.165): If it has sent nothing yet 2 s after the handshake,
  it sends an empty `PAD` (6.1). This way the connection of a program that calls only later stays
  open too. A node sends it immediately over a connection that it keeps (5.2).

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
  responder answers with `kem-ct` as usual, `kem-ct-i = null` and `static-ek-r`, and then
  closes the connection, but in such a way that the response still arrives (over a relay first
  only its own direction, 12.3). The initiator checks the key against the peer ID and according
  to FIPS 203, stores it and establishes the connection anew. If the key does not match, the
  peer ID is wrong (e.g. mistyped): the initiator does not establish the connection anew and
  SHOULD report this to the application as an error of its own, not as “unreachable”.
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

First contact, neither side knows the static key of the other (in the HELLOs only the ML-KEM
fields; 9632 bytes in total, see size below):

```
Initiator                                          Responder
HELLO_I kem-ek, kem-ct-r = null        ──────────▶  (only fetching the key)
                                       ◀──────────  HELLO_R kem-ct, static-ek-r   (checks static-ek-r against the peer ID and stores it)
                       ┄┄┄ responder closes, initiator connects anew ┄┄┄
HELLO_I kem-ek, kem-ct-r, static-ek-i  ──────────▶  (checks static-ek-i against the peer ID)
                                       ◀──────────  HELLO_R kem-ct, kem-ct-i
CALL [1,5,8,["hi"]]                    ──────────▶
```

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

Compared with `classic` (section 4), both static keys known, without tokens:

```
classic (222 bytes) | Message 1: 151 | Message 2: 67 | Length prefixes: 4
pq (4720 bytes) | Message 1: 2465 | Message 2: 2251 | Length prefixes: 4
```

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
  microtask is not enough for this (there are only microtasks between two `await`s); the queue
  is flushed e.g. with `setImmediate`. Over TCP and without padding (metadata level 0, 5.3):

  ```
  echo("hi") alone (26 bytes) | Length: 2 | CALL: 8 | MAC: 16
  three calls batched (42 bytes) | Length: 2 | CALL: 8 | CALL: 8 | CALL: 8 | MAC: 16
  ```
- There is **no keepalive or ping in the protocol**. Liveness comes from the
  transport (TCP/QUIC keepalive, idle timeout). Idling produces 0 bytes.
  Connections SHOULD be closed after an idle timeout and established again when
  needed; before that, `$goaway` (reason 1, 6.6) goes out once. Only the connections to
  relays with a reservation (12.3) and to permanent peers (12.1) are kept open.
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
       `timeoutS` for credits or for room (6.5) while sending an item, the call ends with `ERROR 504`. Only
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
     relays (12.3; the keepalive there only reaches as far as the relay) and hung programs
     whose machine still answers keepalives. A paused but live reader
     answers the ping; so the pause remains allowed. If a side itself does not read on because one
     of its limits is reached (6.5), this time does not count as silence, and an open ping does not
     expire: the answer may already be there (since 0.170). An open `node.conn.hold`
     (12.1) does not count here: it triggers no `$ping`, so that a held connection stays at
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

1. A connection that is more than 20 s younger takes precedence (since 0.120), no matter by
   which path and from which initiator. Connections dialed at the same time are at most 15 s
   apart (deadline of the setup, 12.1); whoever dials again later has lost the old one.
2. Otherwise a direct connection takes precedence over one via a relay (12.3). Both sides know
   whether their connection runs via a relay.
3. Otherwise the connection whose initiator has the bytewise smaller peer ID takes precedence.
4. If both have the same initiator (e.g. a reconnect after a network change), the newer one
   takes precedence.

- **Only from the first message on** (since 0.120): An accepted connection counts only once the
  first transport message of its initiator is there. The initiator often dials several
  addresses at the same time, keeps one connection and closes the others without a word; the
  responder does not know beforehand which one. Until then it winds down no other one because
  of it. The initiator MUST therefore send something immediately over the connection that it
  keeps (over others after 2 s at the latest, 4), and only once it counts on its own side:
  otherwise the other side can already wind down the previous one, and the initiator briefly has
  none. If it has nothing to say, an empty `PAD` is enough (6.1).
- A connection that only asks a question (`features` bit 2, section 4) is never the preferred
  one and displaces no other one.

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
  the preferred connection; `nodeCall` does this by itself (12.1).
- **Note**: If a program opens two connections to the same node with the same key (e.g. the
  app and the command with the same identity), the node winds down one of them. New calls on
  it end with `421`; whoever manages connections themselves then calls over the other one.
- If, as an exception, the two sides regard different connections as preferred (e.g. two
  almost simultaneous ones from the same initiator), each can wind down the other one. Then
  a new one is created the next time one is needed, for permanent peers after about 1 s (12.1).
- How a peer is reached is governed by the connection manager (12.1). A pool without it is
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

Two examples over TCP, without and with padding. Small messages grow to 64 bytes of plaintext,
larger ones only by a few percent:

```
echo("hi") at level 0 (26 bytes) | Length: 2 | CALL: 8 | MAC: 16
echo("hi") at level 1 (82 bytes) | Length: 2 | CALL: 8 | PAD: 56 | MAC: 16
```

```
1000 bytes of frames at level 0 (1018 bytes) | Length: 2 | Frames: 1000 | MAC: 16
1000 bytes of frames at level 1 (1042 bytes) | Length: 2 | Frames: 1000 | PAD: 24 | MAC: 16
```

**Level 2** (not over QUIC, 3.2): Each side sends exactly one Noise message with `S` bytes of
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
- pkarr, the own DHT and the Mainline DHT are turned off (2, 2.1, 2.5).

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
| W9 Integer required | Where this specification requires an integer (`uint` and `int` in Appendix C, keys of maps, arguments of the protocol and administration methods), the receiver MUST reject a floating-point number like any other wrong type. After W3 and W6, only `-0` (`f98000`) and magnitudes outside W2 (e.g. 2^64, `fa5f800000`) still arrive as integral floating-point numbers. In JS both are a `number`, and `Number.isInteger` takes them for integers; a check of its own is needed there. |

Consequence for schemas (7.2): A value of type `float` can arrive as an integer.

### 5.5 Transports with several streams (since 0.158)

A transport like QUIC has many streams in one connection, and their messages arrive in any order. One
common counter per direction no longer works then. This section defines how Noise encrypts each stream
on its own. It applies to QUIC (3.2, since 0.159). Over TCP, the local transport and WebSocket nothing
changes.

- **Handshake:** it runs on the first stream as in section 4, with the same prologue. At the end each
  direction has its key `k`; in the profile `pq` that is `k1'` or `k2'` (4.1).
- **Key per stream and direction:** here `k` itself **never** encrypts anything, not on the first stream
  after the handshake either.

  ```
  stream-key = BLAKE2s-256(key = k, "alligator/2 stream" ‖ uint64be(stream))
  ```

  `stream` is a number that both sides give the stream and that comes only once in a connection. Over
  QUIC it is the stream ID.
- **Message:** as on a byte stream (3), with a counter `n` of its own per stream and direction that starts
  at 0. The value 2^64 − 1 stays unused. Bundling and padding (metadata level 0 and 1, 5.3) apply
  unchanged; level 2 is not yet defined here.

  ```
  uint16be(length) ‖ ChaCha20-Poly1305(stream-key, nonce = 4 zero bytes ‖ uint64le(n), ad = empty, plaintext)
  ```
- **Errors:** an error according to 5.1 on one stream ends the **whole connection**. After an error a stream
  gives out nothing more, not even a later correct message.
- **End of a stream:** Noise does not protect it, somebody in the middle can fake it. Whoever reads MUST
  tell an end within a message (also directly after the length field) from an end between two messages. An
  end between two messages proves nothing either: whether a call is complete, only its frames tell (5.6, 6.2).
- **Encryption of the transport:** if it brings its own, as QUIC does with TLS, that is only a shell. It
  identifies nobody, and nothing in this protocol relies on it.

### 5.6 Calls over several streams (since 0.160)

Over a transport according to 5.5 every call has a stream of its own. If a packet is lost, or an application does
not collect the items of a call, the other calls do not wait with it. Frames, IDs and rules of section 6 stay
the same; in addition:

- **First stream:** After the handshake it carries only `NOTIFY` (also `$goaway`, 6.6) and `PAD`.
- **One stream per call** (kind 0 to 3, also for protocol methods): The caller opens it and first sends `CALL` on
  it. All further frames of the call, in both directions, go over the same stream, besides them at most `PAD`.
- **Connection errors** (5.1) are therefore: on the first stream every frame with an ID; on the others a
  `NOTIFY`, a frame before the `CALL`, a second `CALL`, a frame with another ID and a frame of the callee after
  its `DONE` or `ERROR`.
- **End:** The callee ends its direction directly after its `DONE` or `ERROR`. It discards what its handler still
  sends after that, for instance while the caller cancels. The caller ends its direction only once it has this frame,
  also after a `DONE` or `ERROR` of its own.
- **If a stream ends earlier**, no matter whether cleanly, within a message or with a reset, the call is lost: the
  caller reports `502`, never a result; the callee cancels the handler. Since it is then open whether the remote
  side still considers the ID taken (6.1), the connection ends too: new calls of its own end locally with `421`,
  responses to other calls still have up to 2 s.
- **A stream without a single frame** belongs to a call that did not begin after all. It is ignored.
- **Order** exists only within a call and among the `NOTIFY`s, not between them. Whoever needs one waits for the
  response.
- **IDs** are reassigned as in 6.1. A late frame on the stream of an ended call never belongs to a new call with
  the same ID.
- **The first transport message of the initiator** (4) MUST arrive on the first stream (since 0.174, before that on
  any one). If it calls something first, it sends an empty `PAD` there before that. The responder accepts the
  streams of the calls only after that. So the connection counts (4) before a call runs, and it waits in one place only.
- **Number of streams:** Each side allows the other 256 (3.2). A caller MUST NOT have more than 224 calls of its own
  open, even if it raises the 64 of 6.5: it needs the others for the first stream and for `$ping`. For a remote
  side MAY give back ended streams collectively, at the latest when there are 25.
- **Batching** (5) exists only within a stream.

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
| kind 0 | `call(conn, method, args)` → result | `(call) → result` |
| kind 4 | `notify(conn, method, args)`, no response | `(call)`, result discarded |
| kind 2 | `source(conn, method, args)` → items plus result | `(call, in, out) → result`, `in` is empty |
| kind 1 | `sink(conn, method, args, items)` → result | `(call, in, out) → result`, `out` accepts nothing |
| kind 3 | `duplex(conn, method, args)` → send, close, items, result | `(call, in, out) → result` |

- They are free functions on the connection, not methods of an object.
- `method` is the name or the ID. Via the name, the library checks the kind (6.2) and rejects a
  wrong call locally with 400, without sending.
- `in` reads the input up to its `DONE`; `out` sends items and waits when there is no credit
  (6.3). The handler's result goes out as `DONE`, an error as `ERROR`.
- Your own cancellation (signal, `cancel`, end of a loop, `drop`) sends `ERROR 499`.
  Reading and sending check for cancellation before every step; buffered items no longer
  reach the application afterwards. The result of a cancelled call is the cancellation.
- Items of a call can be read only once. A result that nobody collects produces no
  warning.
- Errors that do not go to the remote side (NOTIFY handlers, everything that goes out as
  `ERROR 500`) are reported by a hook `onHandlerError(method, error)` for logging. A crash of
  the handler (exception, `panic`) goes out as `ERROR 500` without text and to the hook.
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
- An empty `PAD` is also the first message over a connection that a side has dialed itself
  (5.2, since 0.120), at every metadata level.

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

Example `echo("hi")`: `CALL [1,5,8,["hi"]]` = 8 bytes, `DONE [3,5,"hi"]` = 6 bytes. In CBOR:

```
CALL [1,5,8,["hi"]] (8 bytes) | Array head: 1 | Type (1): 1 | ID (5): 1 | Method (8): 1 | Arguments (["hi"]): 4
DONE [3,5,"hi"] (6 bytes) | Array head: 1 | Type (3): 1 | ID (5): 1 | Result ("hi"): 3
```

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
| 421  | not accepted: The callee has already said `$goaway` on this connection (6.6). The handler did not run; the call may be retried on another connection or at another provider, even if it is not idempotent. Also locally for new calls of one's own after a `$goaway` (since 0.111), even if the connection is closed by now (since 0.135) |
| 429  | not now: too many open calls (section 6.5) or another limit (9.2). With the text `busy`: checking the rights took too long (8.5, since 0.150). The handler did not run, the call may be retried         |
| 499  | cancelled by the caller                   |
| 500  | error in the handler                      |
| 503  | target not reachable (relay, 12.3; port forwarding, 12.6) |
| 504  | maximum duration of the handler exceeded or too long without credits (4, 9.2) |
| 502  | connection lost – **local only**, is never sent (section 5.1) |

Codes 400–599 are reserved for the protocol. Codes from 1000 upward are free for
applications. Codes 0–399, 502 and 600–999 MUST NOT be sent. A receiver treats them
like 500. `message` is at most 1024 bytes long; a sender truncates longer texts at a
character boundary, and so does a receiver (since 0.171).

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
  A call that the caller itself has cancelled SHOULD no longer count here, even if the response is
  still outstanding (since 0.171). Otherwise a peer that never responds to `ERROR 499` gradually
  occupies all slots. The other side reads the cancellation before the next `CALL`, so its limit is
  not exceeded. At most 1024 such calls may stay open, further ones keep their slot. Their ID stays
  taken until the response is there (6.1).
  Over QUIC (5.6, since 0.174) the next `CALL` could overtake the cancellation on another stream.
  There, only the response therefore frees the slot, but after 10 s at the latest, and at most so
  many stay open without a slot that together with the caller's own calls there are no more than 224.
- Together with the credits (section 6.3), the frame size (section 5) and the byte budget
  per connection (section 9.2), this limits the memory that a peer can occupy at the other
  side. Credits alone are not enough for that: 64 calls × 16 items × just under 64 KB
  would be up to 64 MB. The byte budget of 8 MB is therefore mandatory (MUST), not merely
  a recommendation.
- The byte budget MAY estimate the size of a value, but in doing so MUST count roughly what it
  occupies **in memory**, not its encoded size (since 0.170): an empty map is one byte on the wire
  and, depending on the language, 32 to 200 in memory. Above the budget, the connection reads no
  further after the current message; so it is exceeded by at most one message
  (65519 bytes on the wire). Items of an ended call no longer count: they then belong to the
  application.
- **Calls held back** (8.7, 8.10) count towards the budget with their arguments and everything that
  arrives for them (since 0.170). If some of it no longer fits, the call gets `ERROR 429` and does
  not run. Not reading on would not help here: then the tokens that the call is waiting for would
  not arrive either.
- **What goes out** (since 0.170) needs a limit just as much. Otherwise a peer that calls and never
  reads the responses makes any amount pile up.
  1. Sending MUST NOT ever stop the node: a frame goes into a queue, even if the peer is not taking
     anything at the moment. No other peer, no deadline and no close waits for it.
  2. If more than 1 MiB is waiting there, further items and `NOTIFY`s of the application SHOULD wait
     locally, even if there are credits. At the callee this counts like waiting for credits (4).
  3. If more than 16 MiB is waiting there, the connection reads no further until the peer has taken
     something. Only someone who does not read the responses gets that far: 64 responses and 64
     calls of its own of the largest length are together 8 MiB. The value MUST NOT be smaller,
     otherwise two nodes can wait for each other.
  4. If the transport takes nothing for 30 s although something is waiting, the connection is
     considered lost and closes hard. The socket MUST really close then, even in the middle of a
     message.

  Over QUIC (5.6, since 0.174), what is waiting on all streams of the connection counts together.
  Above 1 MiB, however, only the items of a call on whose stream something is still waiting have to
  wait; the others keep sending, each one message after the other. Above 16 MiB the connection reads
  no further on any stream. It is lost if nothing is taken on any stream for 30 s. What the library
  for QUIC itself still holds because it has not been acknowledged needs a limit for the whole
  connection as well, not only per stream; recommended are 16 MiB, and per stream at most two
  messages more.
- Transport buffers for not yet decrypted messages SHOULD remain small (a few messages),
  so that the budget really limits memory.
- **Note for applications**: As long as the budget is full, `DONE`, `ERROR` and `CREDIT`
  of other calls do not arrive either, on the whole connection. Whoever waits for the
  result of another call on the same connection before collecting items blocks
  themselves. So collect items (or cancel the stream) before waiting on other calls. A
  stream holds at most 16 items (just under 1 MB); only more than 8 full, uncollected
  streams reach the budget.
- Over QUIC (5.6, since 0.160) the note does not apply: above the budget, only those streams stop reading whose
  call itself has items lying there. All others read on. So the budget is exceeded by at most one message per open
  call.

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

Over QUIC (5.6, since 0.160), what is ready for the calls goes out first. Then the side ends the streams of the calls that
are still open, and last the first stream. When the remote side reads its end, it waits up to 2 s for responses that are in
flight on other streams, and then ends the connection.

**`$goaway`** (since 0.111; ID 2^20, 7.1): Before the graceful close, a side announces that
it accepts no more calls on this connection. This way no call that is currently in flight
is lost. It is a `NOTIFY` with a reason, at most one per direction:

| Reason | Name | When |
|---|---|---|
| 0 | end | The node or the program ends the connection |
| 1 | idle | idle timeout (5, 9.2) |
| 2 | duplicate | another connection to the same peer is preferred (5.2) |
| 3 | limit | a limit (9.2) is reached |
| 4 | direct | a direct connection replaces the one via a relay (5.2, 12.1) |

- The reason only says how soon it is worth reconnecting (12.1). An unknown, missing or
  wrong reason counts as 0.
- **After its own `$goaway`**, a side answers every new `CALL` with `ERROR 421`, `$ping`
  included, and starts no handler. It checks this before the limit for open calls (6.5) and
  before admission (8.10). It discards new `NOTIFY`s. Running calls in both directions finish
  normally. Deferred calls (8.7, 8.10) have not run yet: they immediately get `ERROR 421` with
  its own `$goaway` (since 0.129).
- **After the `$goaway` of the remote side**, it keeps serving the remote side's calls until it
  says `$goaway` itself. Deferred ones get `ERROR 421` if the remote side can no longer be
  admitted (8.10, since 0.135).
- In both cases it starts nothing new on this connection: New calls of its own end locally
  with `421`, including those still waiting for a free slot (6.5). Only its own `$ping` (5)
  continues. This also applies if the connection is already closed after the `$goaway` (since
  0.135): the call never went out and may run elsewhere. `502` means that it may have run.
- **Order** (since 0.135): Its own `$goaway` goes out only once all its own `CALL`s that began
  before it have been sent. Otherwise the remote side would take the connection for finished.
- **Over QUIC** (5.6, since 0.160) the `$goaway` can still overtake a `CALL`. So its second argument says how many `CALL`s
  the side has sent on this connection, without `$ping`. The remote side takes the connection for finished only once that
  many have arrived. If one is missing, it waits as for a side that does not know `$goaway`.
- **Closing**: Once nothing is open any more (calls in both directions, including deferred
  ones, and running `NOTIFY` handlers), all responses are on their way and the `$goaway` of the
  remote side has arrived, the side immediately closes gracefully as above. If it is missing
  because the remote side does not know `$goaway`, the side closes after 2 s without open calls
  and without traffic. A remote side without `$goaway` discards the `NOTIFY` (6.2).
- A responder sends its `$goaway`, like every frame of its own, only after the initiator's
  first transport message (4).
- `closeRpcGracefully` first sends `$goaway` with reason 0. Whoever wants to wait for
  running calls uses `goawayRpc` (TS), `GoawayRPC` (Go) or `goaway_rpc` (Rust) with a reason
  and a maximum waiting time.
- **Stopping a node** in two steps (since 0.152):
  1. The node accepts no more connections and sends `$goaway` with reason 0 on all those it has accepted.
     Then it waits until no incoming call of the application (counted like `open` in 12.5) and no
     `NOTIFY` handler runs any more, at most `closeWaitS` seconds (9.2, 11.4; default 2). Until then the
     handlers may still look for other nodes and call them. If nothing is running, there is no wait.
  2. After that, `$goaway` with reason 0 goes out on all remaining connections, with at most 2 s for running
     calls and no more than what is left of `closeWaitS`. Then the node closes gracefully and finally hard.

  Open holds, `node.load.watch`, port forwardings (12.6, since 0.153) and subscriptions of the admin API do not
  delay the stopping.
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
| 1  | `$token`      | 0    | `[token-ref]`               | `[token-bytes, ? seal, ? root-pq-key]` (section 8.11) | whoever may see it (8.7, since 0.175) |
| 2  | `$lookup`     | 0    | `[peer-id]`                 | `[* address-record]`             | like application methods (section 8) |
| 3  | `$revocations`| 2    | `[root-id, since: uint]` | Items: entries with `seq > since`, ascending; result: highest `seq`, `null` for an unknown root (8.8) | always¹ (with rate limit) |
| 4  | `$describe`   | 0    | `[? language: tstr]` (`language` since 0.146) | map: name → description (7.2)    | always¹      |
| 5  | `$present`    | 0    | `[[* token-ref]]`           | `null` (after verification)      | always       |
| 6  | `$ping`       | 0    | `[]`                        | `null` (4)                       | always       |
| 7  | `$invite`     | 0    | `[code: bstr .size 16, ? back: [root-id, token-result]]` (`back` since 0.85) | `[root-id, token-result]` (2, since 0.84) | always², only over the network and only with `invite` (11.4) |
| 2^20 | `$goaway`   | 4    | `[? reason: uint, ? calls: uint]` (6.6) | – (no response)                  | always (since 0.111) |

¹ In closed mode (section 8.10) only once the peer is admitted.
² Also before admission, with its own throttles (9.2).

- A call of a reserved ID without a defined (or not yet implemented) method is answered
  with `ERROR 404`. `$manifest` with arguments ≠ `[]` is answered with `ERROR 400`, as is
  `$describe` with anything other than `[]` or a text of at most 35 bytes.
- `$token` with anything other than exactly one `bstr` of 16 bytes, and `$present` with
  anything other than a list of such `bstr`, are answered with `ERROR 400`. If the node
  does not know the reference in `$token` as a token of its own, it answers with
  `ERROR 404`. Whoever may not see any tokens (8.7) does not learn this: in open mode it always gets
  `ERROR 403`, otherwise the call waits for the admission.
- `$revocations` with anything other than `[bstr, uint]` is answered with `ERROR 400`.
  A node without storage for revocations answers with `ERROR 404`.
- `$lookup` with anything other than exactly one valid peer ID (1) is answered with
  `ERROR 400`. Every peer that may call the node gets its **own** record (in closed mode
  only after admission); records of others only with the right `$lookup` (`right("$lookup")` or a
  matching `right_prefix`, 8.3; otherwise `ERROR 403` and an entry `forbidden` in the audit
  log, checked for too long as in 8.5). The node answers with the stored record (2). If it has
  none and the requested peer is directly connected to it, it asks that peer for its own
  record, adopts it and passes it on (**one hop**, never further). Only connections on which it
  may already send are considered for this (responder only after the initiator's first
  transport message, 4); otherwise the question would wait until the deadline. Without a record
  the result is `[]`. The receiver verifies every record (2) and takes only the one for the
  requested peer ID.
- `$invite` (since 0.84, 2, PLANUNG EL9–EL12) exists only on a node with `invite` and only
  over TCP or a relay; otherwise, and over the local transport, `ERROR 404`.
  Messages (the same in all implementations): `400` `[code, ? back]`, `arguments too
  large` (CBOR of the argument list over 32 bytes, with `back` over 12 288 bytes; checked
  before the types), `code must be 16 bytes`, `back must be [root-id, token-result]`
  (since 0.85; before that `back must be a token-result`), `back rejected: <reason>`; every
  rejection `403` `invite`; the throttles `429` `too many invite attempts`. `back` is the
  counter-token (2, PLANUNG EL15, IC1); without the bit `mutual`, A ignores it. `token-result`
  as for `$token` (8.11).
- `$goaway` (since 0.111, 6.6, PLANUNG VM11) is always processed by a node, even before
  admission and without a rights check. The node ignores a second one on the same
  connection. As a `CALL`, the ID gives `ERROR 404`, like every ID without a method of this
  kind.
- `$describe` returns the descriptions that do not belong in the manifest (section 7),
  e.g. for a CLI or the admin. A node MAY return an empty map. With a language, `desc` and
  `usage` come in this language as far as they exist (7.2, since 0.146).
- **Prefixes of the node** (0.64): names that start with `admin.` or `node.` belong to the
  node itself: `admin.` for administration (11.1), `node.` for functions of the node that
  authorized peers use (`node.load.*`, 12.5; `node.nat.*` and
  `node.relay.*`, 12.2–12.4; `node.conn.hold`, 12.1, since 0.102, ID 82; `node.dht.info`, 2.4,
  since 0.128, ID 90; `node.dht.join`, 2.3, since 0.129, ID 91; `node.forward.open`, 12.6,
  since 0.153, ID 93; `node.key.sync`, 2.6, since 0.156, ID 94; `node.invite.renew`, 2, since
  0.86, ID 66; `node.devices.revoke`, `node.devices.lost` and `node.invite.gone`, 2, since
  0.94, IDs 75–77). An application's own methods MUST NOT start this way; the libraries reject
  them when the node is started. All other names, e.g. `load`, `load.file` or `nodes.list`, are
  free. A **gateway** that forwards methods of other nodes passes on their application methods
  under the same name; `admin.*` and `node.*` of another node only under a prefix of its own
  such as `storage-1/node.load.get`, because under the bare name the gateway itself always
  answers (e.g. with its own load). If application methods of the same name on two bundled
  nodes do different things, it also passes them on with a prefix; if they do the same thing,
  under one name and distributed (12.5). **A name is no proof of origin** (0.65): every node
  can offer a method `storage-1/node.load.get` or `image.render`. Who answers is established
  only by the peer ID (Noise, 4); which node a caller trusts is governed by roots and tokens
  (8, 8.10). In load balancing the caller therefore chooses only among providers that it
  admits: a fixed list, or groups under `must` that are attested by a token of one of its own
  roots (12.5, 0.95).
- With `$present` a peer submits further tokens during a running connection
  (section 8.7). The references apply in addition to those from HELLO. The node answers
  only once it has fetched and verified the tokens (result `null`). If one is valid, the
  peer is then already admitted (8.10); calls directly after the response are no longer
  held back. Whoever does not wait for the response may get `ERROR 403` over QUIC: there a later call can overtake
  `$present` (5.6).

### 7.2 Descriptions and argument schemas

`$describe` returns per method name:

```
description = {? "desc": tstr, ? "usage": tstr,
                ? "args": schema,     ; always a tuple, because args is an array
                ? "item": schema,     ; items of the output stream (kind 2, 3)
                ? "input": schema,    ; items of the input stream (kind 1, 3)
                ? "result": schema,
                ? "idempotent": bool, ; running it more than once does no harm (12.1, 12.5)
                ? "needs": needs,   ; must, should, important (12.5)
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
  (required field or element is missing), `unknown` (field or element too many), `work` (too many
  steps, see below).
  - `str`: `min`/`max` count UTF-8 bytes, not characters.
  - `int`/`uint` accept only integers (`-0` is floating point, W3), `float` both.
    `min`/`max` compare exactly across integer and floating point; NaN satisfies no bound.
  - `struct` is strict: keys are text only, a key outside `fields` is `unknown`. `map`
    accepts keys according to W5 (text or integer); there is no schema for keys. Whoever
    wants to add keys later uses `map`.
  - `tuple`: `opt` only at the end; an element beyond the `elems` is `unknown`.
  - `enum` compares the canonical encoding and MAY also stand alongside another type.
  - If `t` is missing or the type is unknown, no value matches (`type`).
  - **Steps** (MUST, since 0.171): A check has at most 1 000 000 steps (9.2); the step beyond that is
    the violation `work` at the position where the check is at that moment, even in the middle of a
    `union`. With `validate` (9.3), schema and value come from the peer, and a `union` with a
    thousand forms on each of 60 000 elements would otherwise hold up a program for a long time.
    Every value that is checked against a schema counts 1, plus: 1 per entry if the value is a map;
    1 per 8 keys of the schema; 1 per entry in `fields` and in `elems` of the schema (not for
    `union`, there every form checked counts itself); with `enum`, 1 per 64 bytes of the encoding of
    the value, counted at the comparison. Divisions are rounded down.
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
  admin generate forms from it.

**Texts in several languages** (since 0.146, PLANUNG MB): When the service is created, `desc`
and `usage` of a method and every `desc` in its schemas MAY be a map language → text instead of
a text. The map is never transmitted: the node puts one text in every place, so the response
always has the format above. Names of methods and fields, values from `enum` and error messages
are not translated.

```
text = tstr / {+ language => tstr}    ; only in the service, e.g. {"en": "greets", "de": "begrüßt"}
language = tstr .size (1..35)         ; BCP 47: "de", "de-CH", "zh-Hant"
```

- **Question**: `$describe [language]`. `[]` and an empty language give the **default text**.
- **Selection** (normative, `vectors/schema.json`, `texts` and `answers`), for each text
  separately:
  1. a text without a map applies to every language;
  2. the exact language;
  3. the language without its last part, as often as possible: `zh-Hant-TW`, `zh-Hant`, `zh`;
  4. the default text: `en`, otherwise the first language in the alphabet (bytewise, written in
     lower case).

  Upper and lower case do not count here (ASCII only). Another region of the same language does
  not apply: `de` never becomes `de-CH`. An unknown language is not an error.
- **Limit**: The language of the question has at most 35 bytes (`asks` in the vectors). If it
  is longer, is not a text, or if more arguments come, the node answers with `ERROR 400`
  without a message. It does not check its form otherwise.
- **Older nodes** answer every argument with `ERROR 400`. The asking side then asks once more
  with `[]`. Because `en` gives the same as `[]`, it SHOULD send `[]` right away for English.
- **Check on creation**: The map is not empty (otherwise `value`). Its keys have the form
  `[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*` and at most 35 bytes, and none occurs twice when upper
  and lower case do not count (otherwise `key`). Its values are texts (otherwise `value`). The
  language is in the path: `desc.de: value`. In the description the library first checks
  `timeoutS`, then `desc` and `usage`, then the schemas.
- **Privacy**: The language says something about the person who asks (13.1). A program MAY send
  it only if a person looks at the descriptions (app, `alligator node methods`). The balancer
  (12.5) and `alligator types` (11) always ask with `[]`.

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
  (`ξ = HKDF(seed, "alligator/2 mldsa", 32 bytes)`, FIPS 204 `KeyGen_internal(ξ)`). A root in
  the list MAY have a **scope** (method prefixes and groups, 8.12); without a scope it can
  grant all rights. A node's own key never has a scope.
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
  | `$a + 5 < $b` (forbidden since 0.161) | `$a < $b - 5` |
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
  ignored if it is larger than 4 KB, has more than 8 blocks, a block does not have version 3, a
  Protobuf field does not belong to Datalog v3.0 or a single field occurs twice (limits in
  9.2). Only then does the Biscuit library see the token and check the signatures. The
  allowlist corresponds to the schema of `biscuit-go` v2.2.3. Varints have at most 10 bytes
  (negative integers need all 10) and at most 64 bits, so the tenth byte is at most 1:

  | Message | Allowed fields (number, type) |
  |---|---|
  | Biscuit | 2 `authority` and 3 `blocks` (SignedBlock), 4 `proof` (Bytes) |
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
  | unary, binary | 1 kind (Varint): unary 0–2, binary 0–7 and 10–14 |

  A field that is not in the list, a value that is too large for `algorithm` or a
  kind, an empty set or a set with mixed types: error `token-version`.
  A field with the wrong wire type, or a term or an op without exactly one field:
  `token-format`. Reason: Protobuf silently skips unknown fields. `biscuit-go`
  would read such a `check all` (v3.1, field `kind` in the check) as `check if` and
  ignore third-party signatures (field 4 in SignedBlock); it rejects empty or mixed
  sets, biscuit-auth does not.
  Field 1 `rootKeyId` in the Biscuit is no longer allowed since 0.161 (`token-version`): Alligator
  does not need it, no signature protects it, and so anyone could turn one token into any number of
  tokens with a `token-ref` of their own (TK6).
  **Forbidden operations** (since 0.161, `token-version`): `.matches()` (8), `+` (9, also joins
  texts), `.intersection()` (15) and `.union()` (16) belong to v3.0, but a single one of them can
  take arbitrarily long, and biscuit-auth looks at the clock again only after that. With a regular
  expression in a token of 432 bytes a node in JS stood still for 58 s, and any holder can append
  the check itself (8.6). With `.starts_with()`, `.ends_with()`, `.contains()`, comparisons, `-`,
  `*` and `/` it is possible to say what a token needs.
- **No field twice** (since 0.145): Only the lists may occur several times, that is, `blocks`
  in the Biscuit, `symbols`, facts, rules and checks in the block, body and expressions of a
  rule, the queries of a check, the terms of a predicate, the elements of a set and the
  operations of an expression. Every other field occurs at most once at every level, otherwise
  `token-format`. Reason: of a duplicate field, Protobuf takes the last one, and with `block`
  only that one is signed. An authorizer that itself reads holder, groups or symbols from the
  Protobuf and takes the first one in doing so would believe content that nobody has signed.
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
| `bytes` | `hex:…` | empty bytes (since 0.161: not every parser reads `hex:` without a digit) |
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
persons (13.4). Group and right names describe roles, not persons.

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
  distributed call the selection (12.5). If a node has `group_right("zone:ch", …)`,
  every token with `group("zone:ch")` gets these rights there. Groups that only
  describe where a node is located or what it counts for (zones) are therefore given
  no rights here; their membership is best placed in a separate, narrow token
  (only `holder`, `group`, expiry), separate from the tokens with rights. An
  organization as a group may have rights at the same time.
- Tokens of a root with a scope attest only the groups within its scope, for the
  rights here (never for `admin.*`) as well as for the proof in 12.5 (8.12, since 0.96).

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
- If the evaluation of a token cannot be started or ends with an error, the token grants no rights
  for this call. An error of the Biscuit library MUST NOT end either the connection or the node
  (since 0.161).
- A `CALL` that is not allowed is answered with `ERROR 403`, a `NOTIFY` that is not
  allowed is silently discarded.
- **Checked for too long** (since 0.150): If no token allows the call and the check of at least
  one token ended because it took too long (9.2), a `CALL` is answered with `ERROR 429` and the
  text `busy` instead of `403`: the node then does not know whether the right is missing.
  Nothing was executed, so the caller may always try once more, a balancer also at another
  provider (12.5). A `NOTIFY` is silently discarded in this case too. Too many facts or
  iterations still give `403`, because they do not depend on the load.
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
- Evaluation MUST be bounded (section 9.2: blocks, facts, iterations, time), even within a
  single rule. If the evaluation of a token reaches a limit, it grants no rights for this call.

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
  can also check the responder's tokens, e.g. the groups of a provider in load balancing (12.5).
- **Selection per peer** (since 0.97, PLANUNG EL26): A node names to a peer
  P only those of its own tokens that can be valid at P: first those from an invitation whose
  inviting node or one of that node's own devices is P (`held/<ref>.from`, 11.4,
  without those reported as `lost`), then those without `.from`; one whose `.from` names only
  other nodes, never. At most 8, which is how many `token-ref`s the HELLO holds from metadata
  level 1 on (4). The same selection applies to HELLO_I, to HELLO_R (as soon as HELLO_I names the
  peer ID), to `$token` and to presenting with `$present`; the node's own connection with a relay
  takes the selection for the relay. Otherwise a node with more than 8 tokens could no
  longer choose, and every peer would learn the references of all its tokens.
- **Who sees the tokens of a node** (since 0.175, PLANUNG GZ14): They say what it may do and to
  which groups it belongs. A node therefore answers `$token` only
  - to a peer that it has dialed itself (Noise initiator): otherwise it could not identify itself
    there, and it has chosen that peer ID itself;
  - to a peer that meets the condition for admission at it (8.10): with a validly signed token that
    is not revoked, or as a known peer. This also applies in open mode;
  - for a token that it has itself presented to this peer on this connection with `$present`. This
    way an open service can identify itself before it calls back a caller without a token.

  It treats everyone else as with every call before admission: it holds `$token` back (8.10); in
  open mode it answers with `ERROR 403` as soon as the tokens from the HELLO are loaded. By itself
  (11.1) it presents a new token only to those to whom it also shows its tokens. Over the local
  transport nothing changes. The `token-ref`s in the HELLO are still seen by everyone with the
  `appKey`: they reveal no rights but, like the peer ID, that it is the same node.
- Whoever has accepted an invitation (`$invite`) SHOULD afterwards fetch the tokens from HELLO_R
  that it still lacks (since 0.175): the inviting node shows them only now, and if a human confirms
  the invitation, that often takes longer than the waiting time below.
- Until the tokens from the HELLO are loaded or rejected, the node holds back CALLs
  (except `$present` and a `$token` that the peer may see), in both modes and at most until the
  admission deadline (8.10). Otherwise chance decides whether a call that only such a token allows
  gets `403`. NOTIFYs are not held back.
- If the authorizer does not know a reference, it calls `$token(token-ref)` on the peer.
  It MUST check the hash and SHOULD store the token (with seal) permanently under its
  reference. The hash covers only `token-bytes`.
  For all answers together it SHOULD wait at most three times the time until admission (9.2, since
  0.171) and then go on without the missing tokens. Otherwise a peer that does not answer holds up
  everything that is waiting for its tokens, for example the handover of the network key (2.6).
- From the second connection on, rights thus cost only 17 bytes per token.
- An authorizer MUST check size limits before deserializing a token, and check
  signatures only afterwards (pre-check in 8.2, limits in section 9.2).
- When a token is presented, the authorizer checks in this order: pre-check (8.2), already
  present (same `token-ref`), number of the peer's tokens (9.2), signature of a
  trusted root, once more already present (since 0.161: the same revocation IDs of all blocks in
  the same order, 8.8; the same blocks can be written with other bytes), revocation (8.8), in the
  profile `pq` the seal (8.11), and finally whether `holder` in the authority block contains the
  peer ID of the presenter. A token of another peer does not count (it occupies no slot and does
  not admit). The node reads the holder from the Protobuf without evaluation: `holder` facts with
  exactly one `bytes` term in the authority block.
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
  the token is invalid anyway, and every node SHOULD delete the entry (13.3). This way the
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
- A revocation applies from the next call on. What is already running does not end because of it;
  only a port forwarding checks the right again (12.6). A handler that sends long streams SHOULD
  limit them itself.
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
  `ERROR 404` does. After `null` it asks the same connection for this root again only after the
  interval (since 0.120), otherwise a root that the other side does not know would cost
  messages every minute. A query accepts at most 10 000 entries (9.2).
- **One query holds up no other** (since 0.161): As long as one is running, the node asks nobody
  else about this root. That is why it MUST end: if the answer is not completely there after 30 s or
  if an entry is invalid (`invalid`), the node aborts it. This does not count as a query, another
  connection may ask right away; it asks the same one for this root again only after the interval,
  unless that one has delivered new entries by then. Otherwise the holder of a revoked token could
  prevent the node from ever learning of it: it simply never answers. New entries go into the
  authorizer right after the query of a root, not only after that of all roots.
- **The clock was ahead** (since 0.161): If the node deletes an entry after `until`, or does not
  store one because it is `expired`, it remembers for the root the time at which it did so (the
  latest one, 11.4). If the node's own clock is later more than 5 min before that time, it was wrong
  then: the node sets the gapless `seq` of the root to 0, forgets the remembered time and asks again
  regardless of the interval, that is, the next time it checks (every minute). The entries then come
  once more, and the revoked tokens stay invalid. This is checked when loading and before every
  query. The node measures the time between two queries with a clock that nobody sets.
- If the node learns the ML-DSA-65 key of a root (8.11), it asks for the revocations of that root
  regardless of the interval (since 0.161): until then it could not check any.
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

As a sequence when A is connected to N for the first time (transmission according to 8.7):

```
Root                                 A                                    N
│── root is in the list of roots ────────────────────────────────────────▶│  (trusts the root, configuration)
│── token for A ────────────────────▶│                                    │  (offline, e.g. with an invitation)
│                                    │── HELLO_I with token-ref ─────────▶│  (does not know the token yet)
│                                    │◀──────────────────────── HELLO_R ──│
│                                    │── CALL contacts.put […] ──────────▶│  (defers the call until the token is verified)
│                                    │◀──────── CALL $token [token-ref] ──│
│                                    │── DONE token ─────────────────────▶│  (checks root, revocation, seal and holder)
│                                    │◀───────────────────────── DONE … ──│  (allowed via group_prefix("admins", "contacts."))
                                  ┄┄┄ next connection ┄┄┄
│                                    │── HELLO_I with token-ref ─────────▶│  (already knows the token: 17 bytes instead of the token)
```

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
- Until admission the node answers only `$present`, `$token` for a token that the peer may see
  (8.7, since 0.175), (with `invite`, since 0.84) `$invite`, as a relay with guests the calls
  below, and `node.key.sync` of a peer it has dialed itself (2.6, since 0.156). It holds back
  other calls, including `$revocations`. If the peer is not admitted after the deadline
  (`admissionS` in 11.4, default 10 s), the node closes the connection (measured at the node from
  the end of the handshake; at the peer the transit time is added). When the deadline expires it
  checks once more, because a token may meanwhile have arrived over another connection. The
  deadline applies only until admission: for an admitted peer it does nothing more, after that
  every call decides.
- **Redeeming** (since 0.84, PLANUNG EL12, IE6): While a `$invite` of the peer is running,
  the deadline is suspended, at most 120 s from the start of the call; after that it continues
  with the remaining time. If several are running, it is suspended until the end of the last
  one. If the redemption succeeds, the new token counts as presented, and the peer is admitted
  before the deadline continues.
- **Guests of a relay** (since 0.125, PLANUNG RF2): A relay with `guests` (12.3) answers
  `node.relay.connect` and, if offered, `node.nat.observed` even before admission, but only
  once it has fetched the tokens from the HELLO: whoever has the right is not a guest. It
  continues to hold back everything else. As long as a connection of a guest is running, the
  deadline is suspended, for at most 190 s (10 s until acceptance and the 180 s from 9.2). If
  it is suspended for several reasons, the latest end counts.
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
  `$present`; `$token`, `$present`, `$ping` and `node.key.sync` still work. No rights are gained
  this way. Found in 4b.6: otherwise a node in closed mode severs its reservation at a relay
  that has no token with it after 10 s.
- What the caller already sends for a deferred call (`ITEM`, `DONE`, `CREDIT`), the node
  processes after the call in the same order (since 0.125): the caller may send the first items
  immediately (6.3) and does not know that the call is waiting. Until then it counts against
  the byte budget (6.5). If the caller cancels (`ERROR`), the node answers right away with
  `ERROR 499` (6.2), and the call never runs.
- **A peer leaves before it is admitted** (since 0.135): If it has said `$goaway` (6.6) and
  nothing is running any more that could still admit it, its deferred calls immediately get
  `ERROR 421`. Loading the tokens from the HELLO, `$present` and `$invite` can admit it; for
  that long the calls continue to wait. Otherwise they would keep the connection open until the
  end of the deadline: a stranger that asks a relay a few times in a row would reach the limit
  of 4 connections per peer (9.2).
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
  the same way in both modes, and a stranger sees the tokens of the node in neither of them (8.7).
  To whoever comes with a replaced `appKey`, the closed one applies (2.6).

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
  `admin.` (`""` does not count there); those via groups if it does not start with `admin.`,
  and then only for the groups of the scope to which `access.datalog` gives this method
  (`group_right` exactly, `group_prefix` as a prefix, 8.4; since 0.161 in code). If none applies,
  the token is skipped for this call. This applies to all methods, including `$lookup`, `node.*`
  and `node.load.*`. No fact in the token can influence this decision.
- **Groups in the policy** (since 0.161, TK1): Instead of the policies from 8.5, such tokens are
  subject to a variant with one rule per group that the code has found for this method. The group is
  in it as a constant, the method and the group rights are not in it at all:

  ```
  allow if peer($p), holder($p), group("org:partner");
  ```

  plus, if the direct rules apply, the two rules for `right` and `right_prefix`
  from 8.5, and `deny if true;`. So the token now attests only the holder, the membership and its
  checks. Reason: facts in the authority block act like those of the authorizer. Until 0.160 the
  policy read `method`, `group_right` and `group_prefix` from facts; a restricted root wrote
  `group_prefix("org:partner", "")` into the token, or the method that its group may call as
  `method("…")`, and got every method except `admin.*`.
- **Takeover protection**: Tokens of a root with a scope **never** allow `admin.roots.*`
  and `admin.config.set` (11.1), not even with `adminRemote` and a matching prefix; otherwise
  it could remove its own limits via `admin.roots.scope`. Via groups they never
  allow `admin.*`, even if `access.datalog` maps a group there; other `admin.*`
  only directly with a prefix that starts with `admin.`.
- **Admission, revocation**: unchanged (8.8, 8.10, 8.11); a token of a root with a
  scope admits the peer even if it allows no method. A node's own key
  is not listed in `roots` and never has a scope.
- **Effective immediately**: If a scope changes (admin API or restart), the
  authorizer clears the decision cache (8.5) and the cache of the groups (12.5);
  loaded tokens stay loaded.
- **Proof of groups** (12.5): From each token only the groups within the scope of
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
  "ed01…own",
  {"id": "ed01…dc", "scope": {"prefixes": ["compute."], "groups": ["zone:ch"]}},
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
| Abuse of `node.nat.dialback` | wants other people's machines to be dialed | only the caller's IP, 8 tests per minute, the same address once (12.2) |
| User of a relay | wants to consume bandwidth or read along | right required, limits; encrypted end to end inside (12.3) |
| Active attacker on the network | modifies, replays or drops packets | authenticated keys, AEAD, responder's send lock (4) |
| Stranger without `appKey` | reaches the ports | message 1 fails; limits (9.2) |
| Participant without rights | completes handshakes, generates any number of peer IDs | closed mode (8.10), limits (9.2) |
| Authorized peer | wants more than its token allows, or to exhaust resources | policies (8.5), credits (6.3), limits (6.5, 9.2), argument checking (9.3) |
| Whoever has left (since 0.156) | has the old `appKey`, perhaps still open connections; wants the new one | renewing with exclusion, new key only to peers with a right at that moment (2.6) |
| Thief of a token | has the token bytes, but not the key | `holder` binding to the peer ID verified by Noise |
| Thief of a node or root key | impersonates a node or issues tokens | revocation, short lifetimes, emergency procedure (9.4) |
| Malicious participant in discovery | delivers false, old or oversized records | signature, `seq`, limits, dialing rules (2) |
| Malicious participant in the own DHT | wants to divert searches, fill tables or trigger connections | signed answers and entries, limits per network (2.2) and search; on request only contacts with a token and separate paths (`verify` 2.3, `paths` 2.4) |
| Stranger in the Mainline DHT (2.5, since 0.142) | sees IP and target of every request; wants to forge entries, divert searches or hit the client with packets | key of the day, encrypted ticket, signature, fixed lengths; client only; limits when reading and per search; off by default |
| Supply chain attack | manipulated dependency | requirements for implementations (9.3) |

**Non-goals** (residual risks):
- **A short or guessable `appKey`**: It goes only into the hash of the handshake (4). Whoever a node
  dials can try out any number of values on message 1 without being asked once more. It SHOULD
  therefore be random (11).
- **Who talks to whom**: The metadata levels (5.3) hide content, size and, at level 2,
  also activity, but not the IP addresses of the communicating parties. A relay (12.3)
  hides the IP addresses from each other, but itself sees who is connected to whom. Only
  an anonymization network hides this completely.
- **Mainline DHT** (2.5): Whoever runs enough nodes there close to a target can make an entry
  disappear, but not forge one. A protection like `verify` does not exist in a public network.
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
| handshakes running concurrently (until the first valid transport message, 4) | 64; over QUIC the node wants proof of the address first from 16 on whose QUIC handshake is still running (3.2, since 0.159) | close the oldest one, the new one gets its slot (since 0.165): otherwise 64 connections that send nothing would keep everyone else away |
| new handshakes per IP (without the local transport, 11.1) | 10 per second | close the new connection |
| Duration of a handshake (over WebSocket from TCP accept, including the upgrade, 3.1; until the first valid transport message, 4) | 10 s | close the connection |
| Time until admission (8.10) | 10 s | close the connection |
| Answers to `$token` for the references from the HELLO (8.7, since 0.171) | three times the time until admission | go on without these tokens |
| Idle timeout | 5 min without open calls, incoming `NOTIFY`s with a running handler included (6.5); an open `node.conn.hold` (12.1) counts as an open call (not at metadata level 2 for configured peers) | `$goaway` with reason 1 (6.6), then close |
| open incoming calls per connection | 64 | `ERROR 429` (6.5) |
| buffered bytes per connection (MUST, 6.5) | 8 MB (items the application has not yet picked up, and calls held back; what is estimated is what it occupies in memory) | stop reading from the socket until the application has processed data (backpressure via the transport; no deadlock, because picking up empties the buffer; note for applications in 6.5); a call held back gets `ERROR 429` |
| bytes per connection that are waiting to be sent (MUST, 6.5, since 0.170) | 1 MiB for items and `NOTIFY`s of the application, 16 MiB in total | the application waits; from 16 MiB on, stop reading from the socket |
| something is waiting to be sent, and the peer takes nothing (6.5, since 0.170) | 30 s | close the connection |
| own calls, cancelled and still without a response (6.5, since 0.171) | 1024 | further ones count as own open calls |
| steps of a check against a schema (7.2, since 0.171) | 1 000 000 | violation `work` |
| Tokens per peer | 8 | ignore further ones |
| Size of a token | 4 KB | ignore the token |
| Blocks per token | 8 | ignore the token |
| Datalog evaluation | 1000 facts from the tokens, 100 iterations, 5 ms (always set explicitly, the default values of the libraries differ) | the token grants no rights for this call; do not cache (8.5). The time is wall-clock time and is not always sufficient under load: if the evaluation ends because of the time, the node SHOULD repeat it once; if it takes too long again, it counts as checked for too long: `ERROR 429` `busy` (8.5, since 0.150) |
| Steps of an evaluation if the library measures the time only between the rules (since 0.150) | 10 000 per ms of the time limit, divided by the weight of the token (below) | as checked for too long, without repetition |
| Checks that take too long, per peer (since 0.150) | 8 per second (fixed window from the first one) and together at most a quarter of the time (since 0.151): once they have taken 250 ms, no further one begins, and the window is four times as long as their duration, at least 1 s. Since 0.161 every decision that takes at least a fifth of the time limit (1 ms) also counts towards this duration, across all tokens of the peer | until the end of the window no new evaluation for this peer: each one counts as checked for too long. Stored decisions still apply |
| Token cache | 10 000 entries | evict the least recently used |
| Entries per query of `$revocations` (8.8) | 10 000 | abort the query, continue at the next interval |
| Duration of a query of `$revocations`, per root (8.8, since 0.161) | 30 s | abort the query, ask another connection |
| Manifest cache | 1 000 entries | evict the least recently used |
| Address record | 16 addresses, 1 KB (without `static-ek`) | discard the record |
| Cache of static ML-KEM keys | 10 000 entries | evict the least recently used |
| Fetching static keys (4.1) per IP (not over the local transport) | 10 per minute | close the connection without a response; entry `rejected` with `keyFetch` (9.3) |
| Reconnection for static keys (4.1) | 2 per connection request | connection error |
| concurrent connection attempts of the connection manager (12.1; also with `"connect": false`; an attempt via a relay is one, dialing the relay for it takes no further slot) | 8 | wait, in the order they were started |
| `node.nat.dialback` per caller | 8 per minute (until 0.167: 4), the same address once | `ERROR 429` |
| `node.nat.dialback` concurrently in the node | 4 | `ERROR 429` |
| `node.load.watch` per connection | 1 | `ERROR 429` |
| `$invite`: failed attempts (`403`) per IPv4 address, IPv6 /64 or relay peer (since 0.84) | 5 in 10 min (fixed window from the first failed attempt; `400` and `429` do not count) | `ERROR 429` until the end of the window, but only for codes with which this peer would get no token (wrong, expired, used up; over a relay since 0.125, otherwise since 0.162): otherwise one would lock out all others that are behind the same address or come over the same relay |
| `$invite` in the node (since 0.84) | 4 at once, 60 attempts per minute, counted only with a code that is valid (since 0.162); since 0.125 this applies to each relay peer separately and once to all direct connections together | `ERROR 429` |
| Arguments of `$invite` (since 0.84) | 32 bytes, with `back` 12 288 bytes (CBOR of the list) | `ERROR 400` |
| Relay: reservations | 128 | `ERROR 429` |
| Audit log: entries | 100 per second (fixed window from the first entry), accesses (9.3) their own 100 | discard and count; entry `dropped` (9.3) |
| Audit log: size (since 0.147) | 16 777 216 bytes (16 MiB) per day (UTC), accesses their own 16 777 216 bytes | discard and count until the end of the day; this never displaces old entries, otherwise an attacker could overwrite traces (9.3) |
| Backlog of a live stream of the admin API (11.1) | 1024 items | end the stream with `ERROR 429` |
| Relay: forwarded connections (without those of the guests) | 256 | `ERROR 429` |
| Relay: connections of guests (12.3, since 0.125) | per IPv4 address, IPv6 /64 or relay peer 10 attempts per minute (failed ones too; fixed window) and 4 at once; 8 at once per target; 32 at once in the node | `ERROR 429` `guests` |
| mDNS: responses (2, since 0.172 also per IP) | 20 per second, 5 of them per IP | do not respond |
| Relay: one connection of a guest (since 0.125) | 256 KiB in both directions together, 180 s from acceptance by the target | end both calls with `ERROR 429` `guest limit` |
| DHT: contacts per bucket (2.2, since 0.122) | 20, plus 4 replacements; 2 per /24 (IPv4) or /48 (IPv6) | do not add, do not ask |
| DHT: stored entries (2.2, since 0.122) | 10 000, of these 256 per IPv4 address or IPv6 /64 | an entry of the network with the most makes room (since 0.172), otherwise result `full` |
| DHT: requests per IPv4 address or IPv6 /64 (2.3, since 0.126) | 50 per second | discard, without an answer |
| DHT: `store` per IPv4 address or IPv6 /64 (2.3, since 0.126) | 30 per minute | result `full` |
| DHT: nonces against replay (2.3, since 0.126) | 100 000; from half of that on, 100 per network (IPv4 address or IPv6 /48, since 0.172) | discard new requests, without an answer |
| DHT: the node's own `ping` (2.3, since 0.126) | 20 per second, one open per node | wait (since 0.136); at most 64, beyond that leave out |
| DHT: the node's own searches (2.4, since 0.128) | 8 at once | wait |
| DHT: one search (2.4, since 0.128) | 3 open requests per path, 100 requests in total (divided equally among the paths, since 0.129), 10 s; whoever has not answered after 500 ms no longer takes up a slot (since 0.172) | end the search, what is there applies |
| DHT: checks with `node.dht.join` (2.3, since 0.129) | 4 at once, 3 of them for contacts that nobody is waiting for, and one per IPv4 address or IPv6 /64; 10 s per check | wait, at most 64; beyond that one of the source with the most is dropped |
| DHT: after a failed check (2.3, since 0.129) | pause 1, 2, 4 … at most 60 min per contact; at most 10 000 remembered | do not check, no `ping`; beyond that forget all |
| DHT: `dht.cache` (2.4, since 0.128) | 64 contacts, 7 days | leave out the oldest |
| Mainline: requests (2.5, since 0.142) | 20 per second in total, 1.5 s per answer | wait; after that the node asked counts as failed |
| Mainline: the node's own searches (2.5, since 0.142) | 4 at once; 3 open requests each, 200 requests, 15 s | wait; after that, what is there applies |
| Mainline: one answer (2.5, since 0.142) | 1500 bytes, 8 levels, 8 nodes, `token` 128 bytes, `v` 996 bytes | discard |
| Mainline: `mainline.cache` (2.5, since 0.142) | 64 contacts, 7 days | leave out the oldest |
| Relay: data rate per connection | 1 MB/s | stop reading (backpressure) |
| Relay: duration of a reservation | 1 h, then renew | end the call with `DONE` |
| Connection attempts of the connection manager per target IP (IPv6 per /64, a DNS name by itself; hints of the application included; via a relay the IP of the relay counts if the manager first has to dial it for this) | 10 per minute | skip the attempt |
| open `node.conn.hold` (12.1) | 1 per connection, 256 in the node | `ERROR 429` |
| `node.key.sync` (2.6, since 0.156) | 10 calls per connection and minute, 30 s per call, 16 renewals per direction | `ERROR 429`, `ERROR 504`, `ERROR 400` |
| Port forwarding: connections (12.6, since 0.153) | 64 at once per target, and like every call 64 per connection (above) | `ERROR 429` `forwarded connections` |
| Port forwarding: setting up the connection to the target (12.6, since 0.153) | 10 s | `ERROR 503` `target not reachable` |
| Port forwarding: one direction has ended, and nothing more comes in the other (12.6, since 0.153) | 5 min | end the call with `ERROR 504` |

A node keeps counters per IP address only as long as they limit something; the periods are in
13.3 (since 0.132).

On Datalog evaluation: For the facts limit, the libraries count all facts of the evaluation,
including the local ones (8.4, up to 10 000) and those of the call, but check them only when
new facts are created. A node therefore passes the library
`datalogFacts + number of local facts + 21` (5 facts of the call, at most 16 `arg`); otherwise,
with a large `access.datalog`, every token with a rule fails.

**The time limit MUST also take effect within a rule** (since 0.150). The holder can extend its
token by a block itself (8.6), also by a check that goes through all combinations of many
facts: with 200 facts and three variables that is 8 million, in a token of 2.7 KB. `biscuit-go`
watches the clock itself in doing so. biscuit-auth (Rust, JS) does so only between the rules; a
single call therefore stopped a node in JS for 11 s, with a fourth variable it would be hours.
There the number of steps (`max_steps`; every fact considered counts) limits the work: 10 000
per ms of the time limit, somewhat more than a computer manages in that time. The default value
of the library (1000) is too small: as few as 300 facts in a token or 2000 local facts exceed
it. What the steps end is not repeated, because the token is to blame for that and not the
load.

**A step does not always cost the same** (since 0.161). With every fact, biscuit-auth copies all
variables of the rule and with them the sets that they stand for, and `.contains()` reads a text to
its end. A rule with 200 variables stopped a node in JS for 14 s. Whoever counts steps therefore
divides them by the **weight** of the token, always rounded down, at least one step:
`1 + v²/256 + v·m/32 + t/512`. `v` is the largest number of variables in the body of a rule or
query, every occurrence counts, at least 1; `m` the number of elements of all sets; `t` the length
of the longest symbol in bytes. An ordinary token has the weight 1, one with a list of 100 peers 4.
So even the most expensive check measured in JS takes less than 0.1 s instead of many seconds, and
it counts like every one that takes too long.

Even so, a check that takes too long costs up to twice the time limit, in JS somewhat more, and
rejections because of a limit are not stored (8.5). That is why their number per peer is
limited: otherwise a peer with a valid token could keep the node busy with ever new calls. The
number alone is not enough (since 0.151): on a slow or overloaded computer a check takes so
long that 8 of them do not fit into one second, and the limit would never take effect. That is
why their duration counts too. And it is not enough to count only what reaches the limit (since
0.161): a token that stays just below it costs almost 40 ms per call with 8 tokens. An ordinary
check takes 0.1 to 0.2 ms and does not count. The time limit applies to the whole check of a token.
If the library measures it anew per block (`biscuit-go`), every block gets only its share, at least
1 ms. The node MUST check the limit before a decision and not between the tokens of the same peer:
otherwise an expensive token would hide a good one that allows the call (8.5). A node SHOULD parse
policies and local facts (8.4) only once and evaluate the authorizer once at startup with a probe
token that takes the same path as real calls (policies, local facts, facts of the call, expiry,
prefix). Otherwise the first check can break the time limit: in JS, without warm-up, it takes
about 20 ms because of the compilation of the WASM, with too simple a probe token still 13 ms,
with the real path under 1 ms and afterwards around 0.1–0.2 ms.

Why the byte budget is necessary: Credits limit only the number of items. Without a
budget, a peer could in the worst case occupy 64 calls × 16 items × 64 KB = 64 MB per
connection.

### 9.3 Requirements for implementations

- **Check arguments**: Libraries SHOULD offer a schema for the arguments per method
  (types, lengths; format in section 7.2) and check it before the handler. On a violation
  the node answers with `ERROR 400`. Without a schema, only the size of a frame (5) limits
  the arguments.
  - **Order**: unknown method `404`, wrong kind `400` (6.2), not permitted `403` or checked for
    too long `429` (8.5), only then the schema `400`. This way a peer without the right cannot
    probe the schemas through the errors. A `NOTIFY` with wrong arguments is silently
    discarded.
  - **Message** (SHOULD): `<path>: <reason>` with the path starting at `args`, index and
    integer keys in brackets, text keys with a dot, e.g. `args[0].limits.connections: type`.
    This way all implementations report the same text.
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
- **Audit log**: A node SHOULD log: rejected calls (403) and those checked for too long (429
  `busy`) with peer ID and method, connection errors (5.1), invalid tokens, refused connections
  (9.2, 8.10). The log itself has a rate limit (9.2). Peer IDs appear in it pseudonymously;
  retention periods and truncation of IP addresses are in section 13.3.
  - **Entry** (SHOULD, `vectors/audit.json`): CBOR `audit-entry` (Appendix C), that is,
    `[time-ms, kind, peer, ip, detail]`. `peer` is the pseudonym (16 bytes, 13.3) or `null`,
    `ip` the address in the notation from 13.3 or `null` (always `null` for connections over
    the local transport, 11.1).
  - **Kinds**:

    | Kind | When | `detail` | `peer` | `ip` |
    |---|---|---|---|---|
    | `forbidden` | `ERROR 403` on an app method; forbidden NOTIFY after admission | method name | yes | no |
    | `busy` | checked for too long (8.5, since 0.150): `ERROR 429` `busy` to an app method; a NOTIFY that was discarded for that reason | method name | yes | no |
    | `token` | `addToken` with a result other than `ok`/`duplicate` (8.7); token from `$token` does not match the reference; renewal note with a result other than `ok`/`known` (2.6, since 0.156) | result or `hash`, for a renewal note `renewal ` and the result | yes | no |
    | `conn` | length 0 or decryption failed | `transport` | yes | yes |
    | `conn` | CBOR or frames invalid, rule from 5.1 violated | `protocol` | yes | yes |
    | `rejected` | limit before the handshake (9.2); for `handshakes` (since 0.165) with the address of the one that had to make room | `total`, `handshakes`, `ip`, `rate` | no | yes |
    | `rejected` | limit per peer after the HELLO or with the first message (9.2) | `peer` | yes | yes |
    | `rejected` | fetching static keys per IP (9.2, since 0.101) | `keyFetch` | yes | yes |
    | `rejected` | admission deadline expired (8.10) | `admission` | yes | yes |
    | `invite` | redeeming an invitation with `$invite` (2, since 0.83; written since 0.84) | reason `ok`, `unknown`, `expired`, `used`, `scope` (no group left in `invite.groups`, since 0.162), `declined`, `rate`, for a known invitation ` <id>`; never the code | yes | no |
    | `dropped` | first entry after discarded ones (9.2) that has room again | number as text, for discarded accesses followed by ` access` | no | no |
    | `open` | peer admitted (8.10), only with `log.access` (since 0.147) | `in`: it connected, `out`: this node connected to it, `local`: over the local transport (11.1) | yes | yes |
    | `call` | CALL or NOTIFY accepted, only with `log.access` (since 0.147) | method name | yes | no |

  - **Accesses** (`open`, `call`, since 0.147): only if the operator switches on `log.access`
    (11.4, 13.2). `open` is in it once per connection, as soon as the peer is admitted: in
    closed mode with the first valid token, in open mode and over the local transport
    immediately. `call` is in it once right and arguments are checked, that is, before the
    method runs; whether it succeeds is not in the log. The methods of the protocol (`$…`) and
    `node.…` do not go in, but `admin.…` does, and since 0.153 `node.forward.open`, because a forwarding leads to a
    program behind the node (12.6). Never arguments, results or contents.
  - **Accesses displace nothing**: They have files of their own (11.4), a rate of their own and
    bytes of their own per day (9.2). Otherwise someone with many permitted calls could keep
    the messages about rejected ones out of the log. Both parts are read together, by time;
    with the same time the other entries first.

  - **Sparing** (13): The IP address appears only for events of the connection (`conn`,
    `rejected`, `open`). Arguments never go into the log. A normal end of a connection, socket
    errors and failed handshakes (without a peer ID, mostly scanners; bounded by 9.2) do not go
    into the log. A NOTIFY before admission is discarded without an entry.
  - **Full day** (since 0.147): If an entry no longer fits under the limit of the day (9.2), no
    other one goes in on this day, not even a shorter one. The first entry of the next day is
    preceded by the number of discarded ones. At startup, the size of today's file applies.
  - Errors while writing the log do not stop the node. What cannot be written counts as
    discarded.
  - **Reading** (`admin.log`, 11.1): with a folder, from the daily files starting at the
    day of `since`, otherwise from memory. A node SHOULD read and send day by day, never keep
    all days in memory at the same time (since 0.147). A file with a broken end (abort during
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
- **Logs are metadata**: A log with peer IDs and methods shows who did what when. Logs MUST be
  deleted after 30 days unless the operator explicitly sets another period (13.3); contents of
  arguments do not belong in the log.

### 9.4 Emergency: stolen keys

- **Node key**: revoke all tokens of this holder, generate a new key, issue new tokens.
- **Root key**: remove the root from all root lists (configuration of every node), create
  a new root, reissue all tokens.
- Networks SHOULD use separate roots per area of responsibility, so that a loss does not
  affect everything.
- **Personal data**: check whether personal data is affected and, if so, comply with the
  notification obligations (GDPR 72 h, Swiss FADP as soon as possible; section 13.5).

### 9.5 Time of day

Expiry of tokens and validity of address records depend on the clock. Whoever can tamper
with a node's clock (e.g. via spoofed NTP) can extend expired tokens. Nodes SHOULD
therefore use authenticated time (NTS instead of NTP). If the node's own clock deviates
by more than 5 min from the `seq` times of fresh address records of other peers, the node
SHOULD report this in the log.

A clock that was ahead only briefly makes the node delete revocations that are still needed. It
fetches them again as soon as the clock is right (8.8, since 0.161), but only if it reaches a peer
that knows them.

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
| Overload protection       | none                                          | limits for connections, calls, bytes, tokens |

Alligator v2 is not compatible with 1.x. Alligator 1.x (last version 1.2.2) is no longer
supported: its versions are marked as deprecated on npm, its repository is archived. The
packages of v2 therefore begin with 2.0.0.

Handshake and extra cost compared. With 1.x the whole manifest is added to the handshake, on
every connection; its size depends on the methods and is therefore missing here:

```
1.x: SHS (~320 bytes, without manifest) | SHS: 320
v2 classic (222 bytes) | Message 1: 151 | Message 2: 67 | Length prefixes: 4
v2 pq (4720 bytes) | Message 1: 2465 | Message 2: 2251 | Length prefixes: 4
```

```
1.x: three messages in three chunks (102 bytes) | Box stream: 34 | Box stream: 34 | Box stream: 34
v2: three messages in one packet (18 bytes) | Length: 2 | MAC: 16
```

## 11. Administration

A network is administered with the `alligator` command (a program in Rust, since 0.53;
command line and later the desktop app, see `PLANUNG.md`; output in German or English
according to the system language, `--lang de|en`). The same command also starts nodes, services
of your own (`alligator run <service>`, see below) and nodes without methods of their own:
`alligator run [node.json] [--engine rust|node|go] [--program file]` with admin API. `rust`
(default) runs the node in the process, `node` in Node.js, `go` with the program
`alligator-node`; `--program` takes another program for `node` and `go` that uses the library.
Each engine reports itself with one JSON line on stdout (`peer`, `addresses`, `webSockets`, `quic`,
`local`, `discovery`, `methods`; `webSockets` since 0.90: the URLs of the WebSocket listeners
according to 3.1; `quic` since 0.167: the addresses `ip:port` at which the node takes QUIC, 3.2, missing in
Node.js; since 0.110 `"newKey": true` if the node has just created its seed, 11.4;
since 0.126 with the own DHT `dhtPort`, its UDP port, and `dhtPortTaken`, the desired one if it
was not available, 2.3; since 0.172 `pkarrError` if not every pkarr relay took the entry at
startup, 2). `alligator run` passes on all other lines of the engine unchanged, before and after
the start line (since 0.106; previously the standard output after the start line was lost).
Without a start line after 15 s, the command says what it is waiting for and keeps waiting. The
command writes texts of other nodes (names, descriptions, error texts, results) to the terminal
only without control characters, visible as `\u001b`, and a description stays in its line (since
0.173). If the program has methods of its own, the startup text names their number. Ctrl+C ends
the engine cleanly (it receives Ctrl+C itself) and the command reports "node stopped"; a second
Ctrl+C ends it immediately. `alligator ui` starts the desktop app (`alligator-ui` next to the
command, Tauri, since 0.55); since 0.57 it can also sign (root file, tokens, revocations, tickets
with QR code), and since 0.58 it can start nodes like `alligator run node.json` (the same engines
and the same start line; since 0.115 also a program of your own without a start line, for example
one from `alligator new`: whether it is running, the app asks its node over the local transport),
create new ones like `alligator node init` and edit `node.json`. Nodes started by the app keep
running when the window is closed (icon in the notification area) and end with the app. Since 0.59
it is available as an installer with signed updates (11.5). A ticket from `node.json` without
specified addresses takes the listen addresses except `0.0.0.0`, `::` and port 0 (which only the
system chooses when listening). `root`, `token`, `ticket` and `release` (signing updates, 11.5)
run offline with the root key, `node …` talks to running nodes. This section specifies what every
node implementation MUST offer for this, so that an admin can administer nodes in JS, Go and Rust
in the same way.

`alligator new project|network|service <name>` (since 0.110) creates projects: code per
service under `services/<name>` (Rust, TypeScript or Go), the settings per network
separate from it under `networks/<network>/<service>` (`node.json` and `access.datalog`
according to 11.4, without a seed), and per network one `net.json` with profile, roots and the
address to listen on. The root of each network lies outside the project, in `.alligator` in the
user folder (`ALLIGATOR_HOME`). Only the command reads `project.json` and `net.json`; at
runtime a node needs only its folder with `node.json`.

**The `appKey` of a new network is random** (since 0.144): 16 bytes in base32 as for the peer
ID (1), lower case, 26 characters. In a project it is in `networks/<network>/app.key`, and
every service has a copy next to its `node.json`, which names it as `appKeyFile` (11.4): only
this folder goes onto a server. None of these files belongs in Git; whoever calls `new network`
SHOULD back it up together with the root. `node init` without `--app-key`, `--app-key-file` and
`--invite` likewise makes a new network, with `app.key` next to `node.json`, and says so. The
command never shows the `appKey`, only the path.

- **If `app.key` is missing** when starting with `dev` or `run`, e.g. after `git clone`, the
  copy comes from the network and vice versa. If nobody on this machine has it, a new key is
  created for `dev`; for every other network it is an error that says where the file comes from
  (team or backup). A new key there would be a second network without anybody noticing.
- **Guessable** is an `appKey` with fewer than 20 characters or with the name of the project,
  the network or a service in it (from 3 characters on, ignoring case; a key in the random form
  from above does not count, there it is chance). The command warns on creation, in
  `node check` and, if `dht` or `mainline` is on, at startup and in `node status`. It is not an
  error: tests and networks on only one machine need no secret.
- A project from before 0.144 has the `appKey` in `net.json` and in every `node.json`; this
  still applies, also to new services in it.

`alligator new app <name>` (since 0.113) creates, under `apps/<name>`, a program for the
machines of the users: one node with a key of its own per installation. On the first start it
creates `node.json`, `access.datalog` and the seed in the user's data folder and accepts an
invitation (2); after that it starts without one. It does not listen (no `listen`), keeps the
connection to the inviting service (`connect.keep` with a ticket) and at first allows nobody to
call its methods. The project contains no settings for this.
`alligator dev [name]… [--network dev]` (since 0.110) builds and starts the services of a
project with the tool of their language (recognized by `Cargo.toml`, `package.json` or
`go.mod`) and the settings from this network, shows their output with the name in front, and
rebuilds and restarts a service when its code or its settings change. If it does not build, the
previous version keeps running.
`alligator allow <caller> <service> [--network dev]` (since 0.112) allows one service of a
project to call another one: with the root of the network it issues a token for the peer ID of
the caller, only with the prefix `<service>.` and for at most 90 days, puts it into the
caller's `held/` (bound to the service, 11.4) and enters the service under `peers` in the
caller's `node.json`. Run again, it replaces the token with a new one. In `dev` it knows peer
ID and address from the project (a missing seed is created as on the first start; a service
without a fixed port gets one). In other networks they are under `peers` in `net.json`, entered
once with `alligator network add <service> <peer-id|ticket> [--addr …]`.

`alligator deny <caller> <service> [--network dev]` (since 0.117) takes this back: with the
root of the network it revokes (8.8) all still valid tokens that `allow` has ever issued for
this pair, including renewed ones of which only copies may still exist in the project (11.3),
deletes the token at the caller and the entry under `peers` if `allow` wrote it and it has
stayed the same since. A running service in `dev` gets the revocations immediately
(`admin.revocations.put`), otherwise they are in its `revocations/` (11.4); for a server the
command says which files belong there. This is not a permanent ban: rights from other tokens,
groups and invitations remain. `alligator allow ls [service] [--network …]` (since 0.117)
shows, per network, who may call whom and until when, plus the rights of the groups from
`access.datalog`; it only reads files and needs neither a passphrase nor a running node.

`alligator network renew [--network dev] [--exclude <service|peer-id|ticket>]… [--readmit …] [--fast]` (since 0.155)
gives a network of the project a new `appKey` (2.6), signed with the root of the network: valid after 7 days, with
`--fast` after 1 hour. `--exclude` excludes, `--readmit` readmits. First the command reads what the services in the project already
know. From their files it takes only what a root of the network has signed or a peer to which a token from it now gives `node.key.renew`, and warns about the rest (since 0.164): the new
note repeats the exclusions with the signature of the root, and whoever may write into the folder of a service should not be able to obtain that signature. If one copy fails, the other services get it nevertheless. It writes `renewals.key` next to `net.json` and into the folder of every service, except for excluded ones and for one
with a different `appKey`, about which it warns. Running services in `dev` notice it themselves; for servers the command says which
file belongs there. Since 0.156 one that is connected to the others is enough: it passes the key on. `dev`, `run` and `new service` later fetch from the folder of the network what a service is missing. The command shows
no key, only the path; like `app.key`, the file belongs in the backup and not in Git. `deny` takes away only the
right to call and afterwards names this command.

`alligator node key [--renew] [--fast] [--exclude <peer-id|ticket>]… [--readmit …]` (since 0.156) shows the network key of a running
node (`admin.key.status`, 11.1): since when it applies, who renews it, who is excluded. With an option it calls
`admin.key.renew`. `--exclude` alone uses `later`: if the last key is less than 7 days old, the exclusion waits for the next one.
With `--renew` or `--fast` it happens immediately.

`alligator token revoke <file|revocation-id> --node <node.json|folder>` (since 0.152) revokes a single
token and, like `deny`, writes all revocations of the root into `revocations/` of this node (may be given
several times), even if the token was already revoked. The root MUST be listed there under `roots`, otherwise
nothing is signed. The node reads the files at its next start. If **several instances run with the same key**,
each of them needs the revocations: `admin.revocations.put` reaches only one of them.

`alligator types [target] --lang ts|go|rust [--out file] [--prefix p.]` (since 0.114) asks a
running node for `$manifest` and `$describe` (7) and writes a source file with types and, per
method, a function that calls it. This needs no central registry. The target is the same as
with `alligator node …` (below); an invitation alone is not enough, because `$describe` answers
only after admission (7.1). The file names the node (shortened) and the hash of its manifest;
the same node yields the same file, which is why the command never asks in a language (7.2) and
takes the default texts. Unknown forms of a schema (7.2) become the general value. Names and
descriptions are data of another node: a tool that generates code from them MUST make sure that
they end neither a comment nor a string literal, and SHOULD check received values against the
schema before they get the generated type. The file may be older than the node. When reading a
result or item, the generated code therefore skips, at every level, the fields of a `struct`
and the elements at the end of a `tuple` that its schema does not know; they are not in the
value read. In a `union` it takes the matching form with which it skips the least, on a tie the
first: so a form that matches exactly always takes precedence. Everything else remains an error
that names the place (`result.width: missing`). This applies only to the caller: the node
checks arguments and items of the input stream strictly according to 7.2.

`alligator run <service> [--network dev] [-- arguments…]` (since 0.115) builds a service and
starts it once, the same in every language: Rust with `--release`, the output of the program
unchanged, its exit code is that of the command. Ctrl+C and SIGTERM end it cleanly. `<service>`
is a service of the project or a folder with a package file, its settings are then in `node/`.
**Code takes precedence**: If the folder also contains a `node.json`, the service is started
nevertheless; the node without methods of its own is started by the file itself
(`alligator run folder/node.json`). Whatever follows `--`, the program gets unchanged after the
path of the `node.json`; likewise with `alligator dev` with exactly one service and with
`--program`.

The command line reaches a running node via the admin API (`alligator node …`,
informative):
- **Local target**: `node.json` suffices; peer ID, app key, profile and the address of
  the local transport (11.1) follow from it. No token is needed.
- **Target over the network**: peer ID, address, app key, profile and a token that the
  root has issued to the admin. The admin is a peer with its own identity (`admin.seed`,
  never check it in, like `node.seed`); it SHOULD use the same identity locally as well,
  so that the audit log recognizes it again.
- The remembered target (`admin.target.json`) contains paths, the app key of the network and, after a
  renewal, also the new network keys, but no seed and no token. The command writes it like
  `renewals.key` (2.6), readable only for the user.
- **Network key** (since 0.156): If the remembered target over the network has renewals, the command asks after connecting for what it does not know of them yet
  (2.6), and remembers it with the target, field `renewals`. The next time it dials with the key that applies then. This way it still gets in
  long after a switch. If asking fails, this does not disturb the call.
- **Static keys** (since 0.115): In profile `pq` the command remembers the static key of every
  node that it has reached over the network (4.1), in `admin.keys.json` next to
  `admin.target.json`, at most 100. Otherwise every call would fetch it anew, and
  `keyFetchesPerIp` (9.2) would soon reject them all. The key is public and belongs firmly to
  the peer ID (1); an entry that does not match it does not count. If no response comes even
  when fetching, the command says so and names the possible reasons; it cannot know which one
  it was.
- **Retrying** (since 0.115): `node call` retries a call after `421` once over a new connection
  like `nodeCall` (12.1), streams not.
- **New node from an invitation** (since 0.115): `node init --invite` without `--listen` enters
  no address to listen on; such a node only calls others.
- **No target specified** (since 0.104): first the options, then the remembered target,
  then the `node.json` in the working folder; `--node` also takes a folder (its
  `node.json`). Where peer ID and address are required, a ticket (2) suffices:
  `--peer alg1…` (text or file, `--addr` then only in addition) and
  `node connect <node.json|folder|ticket|peer-id>`; the profile follows from the peer ID.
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
  `$manifest`, `$lookup`, `$describe` and `$ping` via their fixed ID (7.1). `node methods` asks
  the node in the language of the command (7.2, since 0.146); for the built-in methods, command
  and app have texts of their own. `node status` shows the DHT in words (since 0.128): role,
  state, contacts, at how many servers the node's own entry lies; with `verify` it says that
  the contacts are verified (since 0.129). The table of `--candidates` has aligned columns and
  shortened peer IDs (6 characters … 6 characters, like the app). Descriptions of built-in
  methods (`desc` in `$describe`) contain no numbers from PLANUNG.
- **Calling as a node** (since 0.107): `--as <node.json|folder>` uses, over the network
  (`--peer`), the identity of this node and its tokens from `held/`, those for the target first
  (like the node itself, EL26), instead of `admin.seed` and `--token`; the `appKey` comes from
  its `node.json`. This is how to call e.g. as an invited node. Locally `--as` does not apply.
  `node config set invite.groups='["g"]'` switches invitations on.
- **Searching in the DHT** (since 0.128): `node dht lookup <peer-id>` (also a ticket) makes the
  node search only in its DHT (`admin.dht.lookup`) and prints the addresses, one per line,
  plus, on stderr, when the record was published. Nothing found or `dht` off: message, exit
  code 1.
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
  with `--out file`, bytes items go into the file, any other item is an error. Sink and duplex
  send `--in file` in chunks of 32 KiB as bytes, otherwise one item per line of standard input
  (JSON, `hex:…` or text; empty lines do not count, end with Ctrl+Z or Ctrl+D); a duplex shows
  the responses while it is sending. After a stream, the result follows as the last line,
  unless it is `null` (always for a sink). `--in` applies only to sink and duplex, `--out` only
  to source and duplex. With `--balance` (12.5) the same applies; a balanced sink takes its
  input up front as a list, because it can start anew elsewhere. At the end the command closes
  its connections gracefully (6.6), so that a notify also reliably goes out (since 0.69; before
  that, it waited for a response from `$describe` for this).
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
`admin.privacy.*`), plus `admin.privacy.export` 55, `admin.privacy.delete` 56 and
`admin.privacy.log` 85 (since 0.147), `admin.roots.info` 83 and `admin.roots.scope` 84 (0.96;
57–65 are assigned to `node.load.*`, `node.nat.*` and `node.relay.*`, 66–81 to invitations and
own devices, 82 to `node.conn.hold`, 90–92 to the DHT: `node.dht.info` 90, `node.dht.join` 91,
`admin.dht.lookup` 92; 93 to `node.forward.open`), `admin.key.status` 95 and `admin.key.renew`
96 (since 0.156); an application MAY choose others, only 94 is fixed for `node.key.sync` (4,
bit 4). `$describe` delivers for every admin method `desc`, `args`, for streams `item`, and `result` (7.2); the schemas are in
`vectors/schema.json` (`admin`) and are the same bytes in all implementations.
`admin.config.set` takes a `struct` with `mode` (`open`/`closed`), `listen`, `limits` (map with
`uint`), `metadata` (`uint`, 0–2), `adminRemote`, `trustGroupsFrom` (list of root IDs or
`null`, 0.95), `invite` (map, since 0.107) and `log` (map, since 0.147, only over the local
transport); every other key is `unknown`. `limits`, `invite` and `log` change only the
specified keys, the others stay; the whole `node.json` that results is checked (11.4).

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
| `admin.groups.set` | 0 | `[name, [* method], [* prefix]]` | `null`; replaces the group entirely; without methods and prefixes `ERROR 400` |
| `admin.groups.remove` | 0 | `[name]` | `null`; `ERROR 404` if the group is unknown |
| `admin.tokens.ls` | 0 | `[]` | `[* token-ref]` ascending: the node's own tokens as holder |
| `admin.tokens.put` | 0 | `[token-text, ? root-id]` (11.2) | `token-ref`; a rejected token gives `ERROR 400` with the reason (`token rejected: <reason>`); with `root-id`, a token of a root that the node does not trust (since 0.84) |
| `admin.tokens.remove` | 0 | `[token-ref]` | `null`; `ERROR 404` if unknown; also deletes `held/<token-ref>.root` and `.from` (since 0.86) |
| `admin.revocations.put` | 0 | `[entry]` | `null` if new or already known; otherwise `ERROR 400` with the reason (invalid, unknown root, expired) |
| `admin.privacy.export` / `.delete` | 0 | `[peer-id]` | `privacy-export` or `privacy-delete` (Appendix C); access or erasure (13.4); an invalid peer ID gives `ERROR 400` |
| `admin.privacy.log` | 2 | `[peer-id]` | Items: all entries of the audit log about this peer ID (`audit-entry`), the oldest first; result: number of items (13.4, since 0.147); an invalid peer ID gives `ERROR 400` |
| `admin.dht.lookup` | 0 | `[peer-id]` | `address-record / null` (2, as `bstr`): the record with the highest `seq`, searched for only in the DHT (2.4, since 0.128), for at most 10 s; `null` = not found. In the manifest only with `dht`; `ERROR 400` for an invalid peer ID, `503` as long as the DHT is still starting |
| `admin.invites.ls` | 0 | `[]` | `[* invite-info]` (Appendix C) sorted by `id`, never the code; without `invite` `[]` (2, since 0.83) |
| `admin.invites.create` | 0 | `[invite-create]` (Appendix C) | `{"id", "text", "expires", ? "omitted"}`; `omitted` (since 0.127): the addresses as text that did not fit into the invitation (2), in the order of the candidates; missing if all fit; errors `ERROR 400` with path, e.g. `args[0].groups[1]: scope` for a group outside `invite.groups`; without `invite` `ERROR 400` (2, since 0.83) |
| `admin.invites.remove` | 0 | `[id]` | `null`; deletes an open invitation; `id` not 16 lowercase hex characters `ERROR 400`, unknown `ERROR 404`, with still valid tokens of a redemption `ERROR 400` (`close` or revocation in that case) |
| `admin.invites.close` | 0 | `[id]` | `null`; no further redemptions, the tokens stay valid (2, since 0.162, ID 80); `id` as for `remove` |
| `admin.invites.revoke` | 0 | `[id, ? peer-id]` | `uint`: number of revocation entries; revokes the tokens of all redemptions or of one, removes them from the record (2, since 0.84) and closes the invitation (since 0.162); unknown `ERROR 404` `unknown invitation`, peer without a redemption `ERROR 404` `peer did not redeem this invitation`, invalid peer ID `ERROR 400` |
| `admin.invites.pending` | 2 | `[live: bool]` | stream of `invite-pending` (Appendix C), the waiting redemptions (oldest first); with `live`, new and ended ones follow (with `end`); result is the count (2, since 0.85) |
| `admin.invites.confirm` | 0 | `[id, peer-id, ok: bool]` | `null`; confirms or declines a waiting redemption; no matching one `ERROR 404` `no waiting redemption`, otherwise `ERROR 400` with path (2, since 0.85) |
| `admin.invites.accept` | 0 | `[invite-text, ? back-groups: [0*4 name] / null, ? device: bool, ? follow: bool]` | `invites-accept-result` (Appendix C): the node dials A with its own identity and its own tokens and redeems (2, since 0.84); with `back-groups` and the bit `mutual`, with a counter-token (since 0.85; groups outside `invite.groups` `ERROR 400` `back-groups[i]: scope`). Errors: `400` (text invalid, `invitation for another network`), `503` `inviting node unreachable`, `node cannot dial` or the reason of the relay (12.3, since 0.125), `500` `invalid answer to $invite` or `token of the invitation rejected: <reason>`; errors from A (`403`, `429`, `404`) unchanged; `device` says whether B became an own device of A (since 0.94); the node accepts an invitation for that only with the argument `device` = `true`, otherwise `400` (2, since 0.162); with `follow` = `true` the node takes the network key from A from now on (2.6, since 0.166) |
| `admin.invites.root` | 0 | `[]` | `[root-id, ? root-pq-key]` of the invitation root, for entering at other nodes; without `invite` `ERROR 400` |
| `admin.invites.lost` | 0 | `[peer-id]` | `{"revoked": uint, "waiting": uint, "renewed": bool}`: reports an own device as lost (2, since 0.94): root removed, redemptions revoked, also everything that the node has renewed on the word of this device, remaining devices and contacts notified, `appKey` renewed (`renewed`, 2.6, since 0.156); `waiting` = messages not yet delivered. Not an own device `ERROR 404` `unknown device`, already lost `ERROR 400` `device already lost` |
| `admin.invites.devices` | 0 | `[]` | `[* invite-device-info]` (Appendix C): the own devices with root ID, lost yes/no and number of waiting messages (2, since 0.94) |
| `admin.key.status` | 0 | `[]` | `admin-key-status` (Appendix C, since 0.156): who renews the `appKey` (`role`, 2.6), since when the active one applies at this node (since 0.164 not earlier than it has had it), when the next one does and until when an old one still does, who is excluded and who is waiting for it. **Never a key**. A peer ID is there only if this node has excluded it itself or it is an own device, otherwise `null` (the renewal note contains only a hash). `future` only if the last renewal is from the future: until then no other one is possible (2.6, since 0.164) |
| `admin.key.renew` | 0 | `[? admin-key-renew]` | `{"from": uint / null, "also": [* peer-id]}`: renews the `appKey` (2.6, since 0.156); `from` = from when on the new one applies, `null` = the exclusion is waiting (`later`); `also` = other devices of the same owners that are still in (2.6, since 0.164). `out` excludes, `back` readmits. A role other than `leads` `ERROR 400` with the reason, excluding itself `ERROR 400` `this node cannot exclude itself`, an own device `ERROR 400` `an own device: report it lost instead`, excluded itself in a network with a root `ERROR 400`, more than 999 in `out` and `back` together `ERROR 400`, last renewal from the future `ERROR 400` |
| `admin.config.get` | 0 | `[]` | `node-config` (Appendix C): the values from `node.json` with all default values |
| `admin.config.set` | 0 | `[{* tstr => any}]` | `null` |

- **Reading methods**: `admin.status` reports as `version` the protocol version
  `"alligator/2"` (not that of the library), so that all implementations answer alike.
  `admin.peers` delivers every connection, including that of the caller itself
  (`open-calls` at least 1); `address` is `ip:port` with the IP in the form from 9.3, IPv6 in
  brackets. `admin.status` names under `groups` (0.95) the groups of its own tokens in `held/`,
  sorted, valid as in 12.5 (proof), but against its **own** roots; this is only a hint for the
  operator, because whether a caller recognizes them depends on the caller's roots. Without an
  authorizer the key is missing.
- **Identical answers**: Given the same state, all implementations answer with the same
  CBOR bytes, also with the same codes and messages on errors. The only necessary
  differences are: in `admin.status` `peer-id` and `uptime-s`, in `admin.peers` `since` (and
  `peer-id`, `address` of the remote side), in `admin.log` the time and the pseudonym (a
  separate log-key per node).
- **`live`**: After the current state, `admin.peers` is followed by new connections as
  items and closed ones as items with `end`, `admin.log` by every new entry. Nothing MAY be
  missing between the state and the changes. The stream runs until the caller cancels. If it
  falls more than 1024 items behind (9.2), it ends with `ERROR 429`.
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
  `adminRemote`, `trustGroupsFrom`, `invite` and `log` (11.4); every other key gives
  `ERROR 400`. `trustGroupsFrom` takes effect immediately and empties the cache of groups
  (12.5). `seed`, `appKey`, `appKeyFile` and `profile` belong to the identity, `roots` and
  `access` have their own methods. `limits` is merged with the previous limits. The new file is
  checked according to 11.4; with an error it remains unchanged, and the response is
  `ERROR 400` with all findings. The change takes effect only after a restart;
  `admin.config.get` already shows the new file. `announce` and `local` are shown only by
  `admin.config.get`: A wrong address would make the node impossible to find or cut off local
  access.
- **`log` only at the node itself** (since 0.147): Over the network, the node MUST reject an
  `admin.config.set` with `log` entirely (`ERROR 403` with the text
  `"log" can only be changed at the node itself`, entry `forbidden` in the audit log), also
  with `adminRemote` and `right("admin.config.set")`: whoever takes over a node remotely could
  otherwise have their traces deleted with a short period or have it secretly recorded who
  calls what. It is possible only over the local transport or in `node.json`.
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
  - **Address** as multiaddr (2): `/unix/<path>`. On Windows, `/unix/\\.\pipe\<name>` is the
    named pipe; when dialing, the leading `/` is dropped.
  - **Rights**: Every call over the local transport is permitted, as without access
    control (8.1), also in closed mode (8.10, no deadline) and for `admin.roots.*` and
    `admin.config.set` (the takeover protection applies only over the network). Own tokens
    (`held/`), revocations and the audit log apply as usual.
  - **Access** (MUST): only the node's operating system user. On Unix, a socket with
    permissions `0600`. On Windows, a named pipe with an access control list only for the
    SID of this user (`D:P(A;;GA;;;<SID>)`) and without clients over the network
    (`PIPE_REJECT_REMOTE_CLIENTS`); the client SHOULD open with
    `SECURITY_IDENTIFICATION`. The permissions apply from the very first moment, so on Unix with a
    `umask` when binding and not only afterwards (since 0.173). If an environment cannot set the
    access control list (Node.js), it MAY use the default list, which allows other users only to
    read: The node sends only once the client has written (Noise IK, the initiator begins).
    Node.js also cannot refuse clients over the network. A node in Node.js on Windows can thus be
    reached from another computer if the computer of the node accepts file shares and someone logs in there
    with the account of this user or of an administrator. Whoever does not want this sets
    `local: false` or takes Rust or Go.
  - **Double start**: If the address is already occupied, starting the local transport
    MUST fail (Windows: first instance with `FILE_FLAG_FIRST_PIPE_INSTANCE`). A socket
    file behind which nobody is listening is a leftover and MAY be removed. Any other file in this
    place MUST stay, and the start fails (since 0.173): a typo in `local` must not cost a file.
  - **Address** (default): Windows `\\.\pipe\alligator-<peer-id as text>`, otherwise
    `node.sock` in the folder of `node.json` (11.4). Two nodes with the same seed
    therefore cannot listen locally at the same time on Windows.
  - Local connections have no IP address: `admin.peers` shows the text `local` as
    `address`, the audit log `ip: null` (9.3). They do not count towards the per-IP limits
    (`connectionsPerIp`, `handshakeRate`, 9.2): Only the node's user can reach the local
    transport, and a tool opens a new connection for every command. `connections` and
    `handshakes` still apply.
- **Takeover protection**: `admin.roots.*` and `admin.config.set`
  decide whom the node believes at all. By default they MUST be reachable only over the local
  transport. Over the network only with `adminRemote: true`
  (11.4), and then only with a token that names the method individually with `right("…")`.
  `right_prefix`, `group_right` and `group_prefix` are not sufficient for this. The
  authorizer enforces this itself: For these methods, without `adminRemote` every call
  over the network counts as rejected (`ERROR 403`), with `adminRemote` only the first
  policy from 8.5 (`right($m)`). The protection does not apply over the local transport.
  Tokens of a root with a scope never reach these methods (8.12).
  The protection is not a boundary for operators: whoever has `admin.groups.set` and a group can give
  it any other method, and whoever has `admin.invites.create` can have tokens issued for the groups
  from `invite.groups`. `right_prefix("admin.")` belongs only in tokens of operators.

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
              "ct": bstr}           ; XChaCha20-Poly1305(key, nonce, CBOR secret)
secret     = [? seed: bstr .size 32, ? mldsa-xi: bstr .size 32]
```

- Default for Argon2id: 64 MiB, 3 passes, parallelism 1 (in Node with noble about 0.5 s).
  Passphrases SHOULD have at least 12 characters.
- When reading, a tool MUST reject KDF parameters that are too large before computing:
  at most 4 GiB (`m-kib` ≤ 4 194 304), `t` ≤ 16, `p` ≤ 8. Otherwise a foreign file could
  demand any amount of memory.
- **Revocations of the root**: The tool keeps all signed entries (8.8) in a file next to
  the key file (`<file>.revocations`, CBOR sequence), checks them when reading and derives the
  next `seq` from them. If an older backup is restored, it MUST first fetch the entries from
  the network (`$revocations`), so that `seq` is not assigned twice. The file is public, but
  belongs to the backup of the root.
- **Permissions of `alligator allow`** (since 0.117): Next to it is `<file>.allowed` (JSON).
  Per pair it contains caller, service, the entry under `peers` written by `allow` and, per
  token, expiry and revocation ID, never a token. This way `alligator deny` can also revoke a
  token that no longer exists in the project. The file is not secret, but belongs to the backup
  of the root. An expired token is dropped on the next write, unless it is the most recent of
  its pair and not revoked: `{"v": 1, "pairs": [{"caller", "service", ? "peers", "tokens":
  [{"expires": unix-s, "revocationId": hex}]}]}`, per pair the oldest token first.
- If the Ed25519 part is on a YubiKey, `seed` is absent, and the file contains only
  `mldsa-xi`. YubiKeys cannot do ML-DSA.
- Roots SHOULD sign on a machine without a network. Tokens, seals and revocations are
  carried across as files (11.2, 11.1 `admin.revocations.put`).
- A tool with a UI (e.g. `alligator ui`) MAY keep an unlocked root in memory, but MUST
  forget it again after a period without use (the app: 15 minutes) and MUST NOT store the
  passphrase. The key stays in the process that signs; a web UI receives only public
  information (root ID, profile, `root-pq-key`). The period also expires if nobody asks for the root
  any more (since 0.173).
- A tool that takes the passphrase from an environment variable (`ALLIGATOR_PASSPHRASE`) MUST delete
  it from its environment before anything else (since 0.173). Otherwise every program that it starts
  gets it, for example a build tool with the scripts of foreign packages.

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
| `appKey` | yes, or `appKeyFile` | – | 1 to 256 bytes UTF-8 (4) |
| `appKeyFile` | instead of `appKey` | – | path of a file with the `appKey` (since 0.144, PLANUNG AK3), so that it is not in `node.json`. Exactly one of the two: both together `conflict` at `appKeyFile`, neither `missing` at `appKey`. Empty path or unusable content `format`, file not there or not readable `missing`. Neither in `admin.config.get` nor in `.set` |
| `profile` | no | `pq` | `pq` or `classic` |
| `listen` | no | `[]` | multiaddr text `/ip4/…`, `/ip6/…`, `/dns/…`, `/dns4/…` or `/dns6/…`, followed by `/tcp/<port>`; since 0.87 then optionally `/ws` or `/tls/ws` and then optionally `/http-path/<path>` (3.1); or since 0.167 by `/udp/<port>/quic-v1` for QUIC (3.2; with `metadata: 2` `conflict` on this entry, a node in TypeScript does not start with it). An entry with `/tls/ws` (also written as `/wss`) needs `ws.tls` (otherwise `conflict` on this entry). `/ip4/0.0.0.0/…` listens only on IPv4, `/ip6/::/…` only on IPv6 (since 0.79, PLANUNG J1); for both families two entries, gladly with the same port |
| `announce` | no | `null` | addresses of the node's own record (2): list of multiaddr texts (subset from 2), at most 16, none twice; `null` = the public ones from `listen`. In `admin.config.get`, not in `.set` |
| `mdns` | no | off | mDNS on the LAN (2, since 0.100): `true` = `{"answer": true, "ask": true}`, `false` or missing = both off, or an object with `answer` (answer queries for the blinded ID) and `ask` (ask itself when a connection is needed; after a search without an answer, no further one for the same peer for 10 min, after a network change, 12.1, immediately again); missing parts `false`. Errors `mdns` `type`, `mdns.<k>` `unknown`/`type`; `ask` with `metadata: 2` is an error `conflict` at `mdns`. `admin.config.get` always shows the object; not in `.set` |
| `connect` | no | on | Connection manager (12.1, since 0.100): `true` or missing = `{"pkarr": true, "lookup": true, "punch": true, "quic": true, "keep": []}`, `false` = the manager searches for nothing and dials only hints of the application (since 0.102; waiting times and limits still apply), or an object with `pkarr` (look at the relays under `pkarr`, since 0.142 with `mainline` also in the Mainline DHT, never at metadata level 2), `lookup` (`$lookup` at up to three connected peers, relays first), `punch` (hole punching on its own, since 0.108; takes effect only with `"nat": {"punch": true}`), `quic` (dial addresses for QUIC, 3.2, since 0.167; without effect with `metadata: 2` and in TypeScript; with `"connect": false` it applies to the hints) and `keep` (permanent peers, since 0.102: at most 16, each a peer ID in text form or a ticket `alg1…`, whose addresses are hints for every connection to this peer (since 0.118), no peer ID twice, not the own one); missing parts as with `true`. Errors as for `nat`; `keep` not a list or an entry not text `type`, invalid `format`, twice `duplicate`, more than 16 `range`, the own peer ID at start. `admin.config.get` shows the object or `false`; not in `.set` |
| `peers` | no | `{}` | Other nodes by name (since 0.112, PLANUNG PF5): object from a name to a peer ID in text form or a ticket `alg1…` (2), at most 64 entries. A name has 1 to 64 characters from `A–Z a–z 0–9 - _ .`; two names may mean the same peer. The library delivers the peer ID for a name (12.1, `namedPeer`); the addresses of a ticket are hints for every connection to this peer. An entry gives no rights. Errors: `peers` not an object `type`, more than 64 `range`; `peers.<name>` invalid name `format`, not text `type`, neither peer ID nor ticket `format`; the own peer ID at start. In `admin.config.get`, not in `.set` |
| `pkarr` | no | `[]` | At most 8 URLs of pkarr relays (`http://` or `https://`, then a host; at most 256 characters, visible ASCII without `?` and `#`); empty = pkarr off (2, 13.2). With `metadata: 2` an error (`conflict`). In `admin.config.get`, not in `.set` |
| `dht` | no | `false` | Own DHT (2.1–2.4, since 0.121). With it the node opens a UDP port (since 0.126), publishes its addresses and finds others with only the peer ID (since 0.128). `false` = off, `true` = on with all default values, or an object (also `{}`) = on with `mode` (`auto`, `server` or `client`, default `auto`: server as long as the node is reachable from outside), `port` (UDP port of a server, 1–65535, or `null` = the number of the first address for QUIC from `listen` (since 0.167), otherwise of the first one for TCP, default; rules in 2.3), `bootstrap` (at most 16 start contacts `<ip4\|ip6\|dns\|dns4\|dns6>/udp/<port>`, optionally with `/alg-dht/<peer-id>`, port not 0, none twice; default `[]`), `scope` (`public`, default, or `lan` for networks that are entirely private), `verify` (only contacts that show a token with the right to `node.dht.join`, default `false`; 2.3, takes effect since 0.129), `paths` (separate paths per search, 1–4, default 1; 2.4, takes effect since 0.129) and `perSubnet` (contacts per /24 or /48 and bucket, 0–20, 0 = without a limit, default 2). Errors: `dht` `type` (also for `null`); `dht.<k>` `unknown`, `type`, `range`, for `mode` and `scope` `format`; `dht.bootstrap` `type`/`range`, `dht.bootstrap[i]` `type`/`format`/`duplicate`. Switched on with `metadata: 2` an error `conflict` at `dht`. `admin.config.get` always shows the object with all values and in addition `on`; in `node.json` there is no `on`. Not in `.set` |
| `mainline` | no | `false` | Public Mainline DHT, only as a client (2.5, since 0.142), independent of `dht` and `pkarr`. With it, nodes of strangers worldwide see the IP of the node. `false` = off, `true` = on with all default values, or an object (also `{}`) = on with `port` (UDP port of its own, 1–65535, or `null` = any, default; if it is not free, the node does not start) and `bootstrap` (at most 8 start contacts `<host>:<port>` with DNS name or IPv4 address, port not 0, none twice; `[]` = only `mainline.cache`; default `router.bittorrent.com:6881`, `dht.transmissionbt.com:6881`, `dht.libtorrent.org:25401`). Errors: `mainline` `type` (also for `null`); `mainline.<k>` `unknown`, `type`, `range`; `mainline.bootstrap` `type`/`range`, `mainline.bootstrap[i]` `type`/`format`/`duplicate`. Switched on with `metadata: 2` an error `conflict` at `mainline`. `admin.config.get` always shows the object with all values and in addition `on`. Not in `.set` |
| `roots` | no | `[]` | root IDs in text form (8.11) or objects `{"id", "scope"}` with a scope (8.12, since 0.96; the form `{"id", "groups"}` from 0.82 is an error `unknown`), no ID twice, not even in both forms; in profile `pq` none from `classic`. Errors with path: `roots[i]` `type`; `roots[i].id` `missing`/`format`/`profile`/`duplicate`; `roots[i].scope` `type`; unknown key `roots[i].x` or `roots[i].scope.x` `unknown`; `roots[i].scope.prefixes[j]` or `…groups[j]` `format`/`duplicate`, more than 32 `range` |
| `mode` | no | `closed` | `closed` or `open` (8.10) |
| `metadata` | no | `1` | metadata level 0–2 (5.3); bits 0–1 of the features in the HELLO |
| `access` | no | `null` | path of `access.datalog` (8.4); `null` = no local group rights |
| `limits` | no | 9.2 | object with the limits below |
| `adminRemote` | no | `false` | `true` or `false`: `admin.roots.*` and `admin.config.set` also over the network (11.1) |
| `trustGroupsFrom` | no | `null` | From which roots the node believes groups (12.5, since 0.95): `null` = from all roots it trusts; otherwise a list of root IDs in text form (8.11), none twice, profile rules as for `roots`; empty = from none. Error `trustGroupsFrom` `type` or `trustGroupsFrom[i]` `format`/`duplicate`. An entry that is not listed under `roots` (nor is the node's own key) is allowed, but counts for nothing; `node check` warns about it, and about several roots without `trustGroupsFrom`. In `admin.config.get` and `.set` |
| `local` | no | `null` | local transport (11.1): `null` = default address, path (relative to `node.json`; on Windows with `\\.\pipe\` at the beginning) or `false` = off |
| `log` | no | `{"keepDays": 30, "ipDays": 7, "access": false}` | Audit log (9.3, since 0.147). Periods in days (13.3): `keepDays` 1–730, an entry stays for that long; `ipDays` 0–730, its IP address is in it in full for that long, 0 = truncated already when writing. If `ipDays` is missing, 7 applies or `keepDays` if that is smaller. `access`: `true` also writes every admitted connection and every accepted call into it; that is more personal data (13.1). Errors: not an object (also `null`) `type` at `log`; `log.<k>` `unknown`, `type`, `range`; `ipDays` greater than `keepDays` `conflict` at `log.ipDays` (only if both are valid by themselves). In `admin.config.get`; in `.set` only over the local transport (11.1) |
| `load` | no | `false` | `true` or `false`: offer `node.load.get` and `node.load.watch` (12.5, 13.2). In `admin.config.get`, not in `.set` |
| `nat` | no | `true` | NAT assistance and hole punching (12.2, 12.4): `true` (all), `false` (nothing) or individually `{"observe", "dialback", "punch"}` with `true`/`false` each, missing entries `true` (since 0.78, PLANUNG Y1–Y5). `observe` offers `node.nat.observed`, `dialback` `node.nat.dialback`, `punch` `node.nat.punch` and `node.nat.sync` and permits hole punching. In the checked configuration always as an object. In `admin.config.get`, not in `.set` |
| `portMapping` | no | `false` | `true` or `false`: ask the router via UPnP-IGD to forward the node's own port (12.2), only for the IPv4 addresses from `listen`. In `admin.config.get`, not in `.set` |
| `relay` | no | `{"serve": false, "guests": false, "use": []}` | object; `serve`: offer `node.relay.*` to peers with the right; `guests` (since 0.125, only with `serve`): `node.relay.connect` briefly also for peers without the right; `use`: at most 4 relay addresses `…/tcp/<port>/alg-relay/<peer-id>`, none twice, at which the node holds a reservation (12.3; also over WebSocket, 2, and since 0.167 over QUIC, `…/udp/<port>/quic-v1/alg-relay/<peer-id>`). Several may name the same relay, such as one for QUIC and one for TCP. In `admin.config.get`, not in `.set` |
| `forward` | no | `{}` | Port forwarding (12.6, since 0.153): object from a name to a target `<host>:<port>`, at most 32 entries; empty = off. Names as in `peers`. Host as in `ws.origins` (DNS name, IPv4 or `[IPv6]`), port 1–65535 without a leading zero; two names may mean the same target. Errors: `forward` not an object `type`, more than 32 `range`; `forward.<name>` invalid name `format`, not a text `type`, not a target `format`. In `admin.config.get`, not in `.set`: whoever only manages the node from afar opens nothing in its network with it |
| `ws` | no | `{"origins": [], "trustedProxies": [], "tls": null}` | object (3.1, since 0.87); missing entries get the default. `origins`: at most 64 origins `http://` or `https://` with host and optional port, without path, none twice, or exactly `["*"]`; empty = no browser. `trustedProxies`: at most 16 IP addresses or prefixes (`a.b.c.d/n`, `ip6/n`), none twice. `tls`: `null` or `{"cert": pfad, "key": pfad}` with PEM files, both not empty. More precisely since 0.88: host as in 2 (DNS name, IPv4 or `[IPv6]`), port 1–65535 without a leading zero, prefix length 0–32 or 0–128 without a leading zero; entries remain as written, and "twice" means identical text (the node likewise compares `Origin` as text, 3.1). In `admin.config.get`, not in `.set` |
| `proxy` | no | `null` | HTTP proxy for outgoing connections (3.1, since 0.87): `null` = from the environment variables `HTTPS_PROXY`/`HTTP_PROXY` with `NO_PROXY`, `false` = none, or `http://host:port` (visible ASCII, at most 256 characters; host and port as for `ws.origins`, since 0.88 explicitly without user and without path). In `admin.config.get`, not in `.set` |
| `hw` | no | `null` | equipment for `node.load.*` in the form `hw` from 12.5 (points a power of two times 25); not an object: `type`, unknown key in it: `unknown` with a path like `hw.cpu.smt`, every other error `format` on `hw`. In `admin.config.get`, not in `.set` |
| `invite` | no | `null` | invitations (2, since 0.83): `null` = off, otherwise `{"groups": [1*16 name], "confirm": false}`: the groups that invitations may grant (scope of the invitation root), and whether new invitations require a confirmation if `admin.invites.create` says nothing else. Errors as for roots with a scope, with the paths `invite.groups` and `invite.groups[i]`; `confirm` not a bool `type`; other key `unknown`; not an object `type` on `invite`. In `admin.config.get`, not in `.set` |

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
| `dials` | 8 | 1–256 (concurrent connection attempts, 12.1; since 0.101) | | `dialsPerIp` | 10 | 1–1000 (attempts per minute and target IP; since 0.101) |
| `keyFetchesPerIp` | 10 | 1–10 000 (fetches of static keys per minute and IP, 4.1; since 0.101) | | `holds` | 256 | 0–65 536 (open `node.conn.hold` in the node, 12.1; 0 = none; since 0.102) |
| `dhtRequestsPerIp` | 50 | 1–10 000 (requests to the own DHT per second and IP, 2.3; since 0.126) | | `dhtStoresPerIp` | 30 | 1–10 000 (`store` per minute and IP, 2.3; since 0.126) |
| `dhtEntries` | 10 000 | 0–1 000 000 (entries for others, 2.2; 0 = none; since 0.126) | | `closeWaitS` | 2 | 1–3600 (how long the stopping node waits for running calls, 6.6; since 0.152) |

- **Strict**: Unknown keys, also in `limits`, are errors; this way typos are noticed.
  Missing values get the default.
- **Numbers**: Whole numbers within the range. `1.0`, `1e3` and `6.4e1` count as whole
  numbers, because JavaScript does not distinguish them from `1`, `1000` and `64`.
- **Addresses**: IPv4 only in dotted notation without leading zeros, IPv6 according to
  RFC 4291 without a zone (`%eth0` depends on the machine), DNS names made of labels with
  `A–Z a–z 0–9 -`. Port 0–65 535 without leading zeros; 0 means "chosen by the system".
- **Paths** (`seed`, `appKeyFile`, `access`, `ws.tls.cert`, `ws.tls.key`) are relative to the
  folder of `node.json`.
- **Seed file**: exactly 64 hex characters, trailing whitespace allowed. Tools create it
  with permissions `0600` and never overwrite an existing one. On Unix, a node SHOULD
  warn at startup if other users are allowed to read it.
- **App key file** (`appKeyFile`, since 0.144): the `appKey` in one line, UTF-8, 1 to 256
  bytes. A line end at the end (`\n` or `\r\n`) is not part of it. Control characters (thus
  also a second line), a space at the start or end and a BOM are an error (`format`): they
  cannot be seen, and the node would be in another network without anybody noticing. If the
  file is missing, a node NEVER creates it itself, not even on the first start: a new key would
  be a new network. The `appKey` is regarded as secret (2); tools create the file with the
  permissions `0600` and name only its path.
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
  Content: CBOR `[highest seq, [* entry], gapless seq, ? deleted at]`, entries in ascending order of `seq`.
  An older file with two elements counts as gapless up to 0 (the node queries everything anew
  once). `deleted at` (Unix time in seconds, since 0.161) is there only if the node has already
  deleted or skipped an entry as expired: the latest time at which it did so (8.8). A node before
  0.161 does not read such a file and queries everything anew. Writing is done via a temporary file and renaming. The file is not trusted: At startup
  the node checks every entry again (8.8) and deletes expired ones; before every query it
  deletes expired ones again.
- **Contacts of the DHT** (2.4, since 0.128): file `dht.cache` next to `node.json`, only with
  `dht`. Content `dht-cache` (Appendix C): the contacts of the table that have answered in the
  last 24 h, plus the previous ones from the file that are younger than 7 days; per peer one
  with the most recent time, the most recent first, with the same time by peer ID, at most 64.
  A time in the future counts as now. The node writes it every 10 min and on exit, like the
  other files first next to it and then renamed, readable only for its user. Without contacts
  there is no file. A broken one counts as empty; the node starts nevertheless. It can be
  deleted at any time.
- **Renewals of the `appKey`** (2.6, since 0.154): file `renewals.key` next to `node.json`. It contains
  keys and, like `app.key`, never belongs in Git or an image; the name matches the pattern `*.key`, which
  `alligator new` already enters for this.
- **On the way out** (2.6, since 0.156): file `renewals.todo` next to `node.json`, content `renewals-todo` (Appendix C): whether the node is a guest in the network or never becomes one (`founder`, since 0.163), and whom it
  is to exclude or has excluded. The peer ID of an excluded one is there so that the operator sees who it is. It exists as soon as the node has accepted an
  invitation or excluded someone, since 0.163 also as soon as someone has redeemed an invitation from it or it has an own device.
  At most 1000; if it is broken, the node does not start, otherwise it would perhaps take itself for the founder. If it is missing, the node reads from its tokens what it was (2.6).
- **Contacts in Mainline** (2.5, since 0.142): file `mainline.cache` next to `node.json`, only
  with `mainline`. Content `mainline-cache` (Appendix C), otherwise everything as with
  `dht.cache`: 64 contacts, 7 days, every 10 min and on exit.
- **Audit log** (SHOULD, 9.3): subfolder `audit/` next to `node.json`. Per day (UTC) one file
  `YYYY-MM-DD` with the entries as a CBOR sequence (`audit-entry` one after another), appended.
  Accesses (`open`, `call`, since 0.147) are likewise in `audit/access/`, with a `truncated` of
  their own; when switched off, the node reads and truncates what is still there. The log-keys
  (13.3) are kept in `audit/keys` as CBOR `[* [start-ms: uint, key: bstr .size 32]]`. To
  truncate, a file is rewritten via a temporary file and renaming. When cleaning up, the node
  goes through file by file and reads only (since 0.147): those of today and yesterday, those
  with IP addresses that are due and those whose first entries are too old. It reads them up to
  the first broken entry and rewrites them without the broken remainder; if nothing is
  readable, it deletes them. The file `audit/truncated` names the last day (`YYYY-MM-DD` and a
  line end) on which and before which all IP addresses are truncated; for this it no longer
  reads these days. If it is missing or broken, the node reads every day once more. If the node
  writes into such a day (clock set back), it afterwards names the day before.
- **Own tokens** (SHOULD, 11.1): Tokens that the node presents as holder are kept in the
  subfolder `held/` next to `node.json`, name and content as in `tokens/`. At startup it
  loads them and checks the hash as there. A token of a foreign root (invitation, since
  0.84) has next to it `held/<token-ref>.root` with the root ID in text form (11.2) and a
  line end; this file is not a token. A token from an invitation also has
  `held/<token-ref>.from` with `<peer-id> <unix-s>` and a line end: the inviting node in
  text form and when the token arrived (since 0.86, 2, PLANUNG IR5). The node then renews
  it; without `.from` (e.g. after `admin.tokens.put`) it does not. `.from` without `.root`
  (since 0.112, this is how `alligator allow` stores it, 11) binds a token of any root to one
  node: it is presented only to that node (8.7) and not renewed. With it the node also admits
  the named peer (8.10), without rights. Since 0.94, the lines `devices <peer-id> …` (the other
  devices of the inviting node) and `lost <peer-id> …` (those reported by them as lost)
  optionally follow, each separated by a space (2, PLANUNG IG3, IG8). Since 0.156 the line `key`
  follows if the node came into the network through this invitation (2.6). Since 0.162 also
  `inviter <peer-id>` if a device other than the one that invited has renewed, and `back <id>` for a
  counter-token: `<id>` is the node's own invitation for which it came, `<peer-id>` the one that gave
  it. Such a token is presented only to that one (that of an own device to all), is renewed at that
  one and does not make it an inviting node.
  Since 0.163 `guest` if the node became a guest through it, and `settled` as soon as it is settled
  what the node is for the key of the network. A node skips lines that it does not know.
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
  suffices; `https://` comes with TLS. Whoever controls the connection cannot forge updates, but can
  withhold them and deliver an older one instead of the latest, as long as it is newer than the
  app's own version: the manifest does not have an expiry date yet.
- **Another trust anchor** decides whose programs are installed. That is why the app asks with a
  dialog of the system before it adopts one (since 0.173).
- **Installing** (Windows): The app downloads the installer into a new folder with a random name,
  opens it in such a way that nobody can change it any more, and checks SHA-256 once more; only then
  does it start it (since 0.173). It stops the started nodes, starts the NSIS installer
  with `/P /UPDATE /R` (passive, as an update, restart afterwards) and exits. Elsewhere it
  opens the installer for the user.
- **Signing**: `alligator release sign --version 1.2.3 --installer [target=]file… [--base-url
  http://…/]`, check with `release show`, trust anchor with `release trust`.
- **Start at login** can be switched off and is off by default: Windows value `Alligator`
  under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, macOS a LaunchAgent, Linux
  an entry in `~/.config/autostart`. Started this way (`--autostart`), the app shows only
  the icon in the notification area. It starts nodes with "Start with the app" („Mit der
  App starten“; list `autostart-nodes.json` in the configuration folder) on every start.
- **Child processes**: Engines that `alligator run` or the app starts as separate
  processes (`node`, `go`) end with them, even after a crash (Windows: job object with
  `KILL_ON_JOB_CLOSE`; Linux and macOS to follow).
- **What the web part of the app may do** (since 0.173): It runs separately from the part that holds
  keys and opens files, and that part checks for itself:
  - It never reads or writes files with a key (`*.seed`, `*.root`, `*.key`) and the folders of the app
    for the web part.
  - It writes only where the user has chosen the place in the dialog of the system. Otherwise it asks
    itself, likewise before a path on another computer, before a copy with keys and before the first
    start of a program of the user's own. A program that has been allowed is then in `programs.json`
    in the configuration folder.
  - It keeps connections that are to stay, with ticket, tokens and `appKey`, in `connections.json` in
    the data folder, only for this user. Of these, the web part sees peer and kind.
- **Links and second start**: A link `alligator://…` (2) starts the app a second time; this start
  hands it to the running app and ends. Without a link it only brings the window of that app to the
  front (since 0.173). The running app listens on `127.0.0.1` and writes port and secret to
  `instance` in its local data folder. Both sides show each other that they know the secret, without
  sending it; only then does the link go across (since 0.173). Otherwise whoever takes the same port
  after the app has ended would get it. The app does not take a link with spaces or quotation marks.
  It registers itself with the system only if no other existing program is entered there or if it is
  an installed one itself.

## 12. Connection setup, NAT traversal and load balancing

These building blocks build on top of the protocol: calls, streams, tokens and
address records. They need no new frame types.

### 12.1 Connection manager

Every implementation SHOULD offer a connection manager. The application only names
a peer ID; the manager finds the addresses, establishes the connection, keeps it and
re-establishes it. It belongs to the running node: All connections of the node, its own and
accepted ones, are in one pool per peer ID; which of them is preferred is defined in 5.2.

| TS | Go | Rust | What it does |
|---|---|---|---|
| `nodeConnect` | `NodeConnect` | `node_connect` | returns the preferred connection to a peer ID or establishes one; optionally with addresses as hints and a deadline of its own |
| `nodeCall` | `NodeCall` | `node_call` | the same, and over that connection a call (kind 0) by name |
| `namedPeer` | `NamedPeer` | `named_peer` | delivers the peer ID for a name under `peers` (11.4, since 0.112); error if the name is missing |
| `nodeDial` | `NodeDial` | `node_dial` | dials only the given addresses, without a search, without the waiting time and without the limits for attempts; the connection goes into the pool |
| `onPeer` | `OnPeer` | `on_peer` | option when starting the node: reports every change of a peer's state |

- **Course** of `nodeConnect`:
  1. If there is a preferred open connection (5.2), it is the result at once.
  2. If a setup to this peer is already running, all wait for that same one. At most one
     runs per peer. Hints that come with later callers join the running race (since 0.167).
  3. If the waiting time after a failed setup is still running and there are no new hints,
     the error `backoff` comes at once (below).
  4. Otherwise the manager asks all sources at the same time and dials as soon as the first
     address is there. The whole setup has a deadline of 15 s.

  It fails if there is no address, if all attempts fail, if the deadline expires or if a
  limit for connections is reached (`limit`, 9.2).
- **Sources** (since 0.100). All start immediately and do not wait for each other; every
  address enters the running race as soon as it is there:
  1. hints: addresses that the application specifies; after them those from the tickets in
     `node.json` (11.4), first those under `connect.keep`, then those under `peers` (since
     0.112). Since 0.118 those from `connect.keep` also apply to every connection to this peer,
     not only when the manager establishes it on its own,
  2. the address book (2),
  3. mDNS, only with `mdns.ask` (11.4), at most 3 s; sparingly according to 2,
  4. pkarr at the relays from `pkarr`, only with `connect.pkarr` and not at metadata
     level 2, at most 5 s per relay; at the same time, as a source of its own, the Mainline DHT
     (2.5), only with `mainline` and `connect.pkarr` (since 0.142), at most 15 s. Every entry
     with a higher `seq` than those before it joins the running race immediately, none goes
     into the address book,
  5. `$lookup` (7.1), only with `connect.lookup`, at up to 3 connected peers: first the
     relays from `relay.use`, then the oldest connections, never over the local transport,
     at most 5 s per peer. A record that is found goes into the address book,
  6. the own DHT (2.4), only with `dht` (since 0.128), at most 10 s. Dialing begins as soon as
     the first valid record is there; a later one with a higher `seq` goes into the address
     book and joins the running race with its addresses (since 0.136). So the setup fails only
     when the search has ended too. There is no switch of its own under `connect`.

  Addresses from the address book, pkarr, Mainline DHT, `$lookup` and DHT are filtered like
  other peers' addresses (2), hints are not.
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
- **QUIC and TCP** (since 0.167, PLANUNG QU4k): If an address for QUIC and one for TCP or WebSocket with the same
  IP address or the same name wait in one class, the one for QUIC begins, whatever order they came in. If TCP or
  WebSocket wins there all the same although QUIC had begun before, the network probably does not let UDP through.
  Then TCP begins with this peer for 30 min, or until the next network change; the addresses for QUIC follow
  behind. So a network without UDP mostly costs 250 ms only once in 30 min. For a relay address this applies to the
  connection to the relay. Which connection is preferred (5.2) does not depend on the transport: an open one over
  TCP stays.
- **Sharing the relay connection**: For a path via a relay, the manager uses an open
  connection to this relay, including that of the reservation (12.3). If it has to open one
  specifically for this, it closes it gracefully (`$goaway`, reason 0) as soon as the last
  inner connection over it ends.
- **First message**: Over every connection that it dialed itself and keeps, the node sends an
  empty `PAD` right after the handshake (5.2, since 0.120) and calls `$manifest` if it does not
  have the manifest yet. It needs it for calls by name anyway, and a responder in closed mode
  may then send frames and fetch the tokens instead of dropping the connection after the
  deadline (4, 8.10).
- **States** of a peer, as named by `onPeer` and `admin.status` (`keep`, Appendix C):

  | State | Meaning |
  |---|---|
  | `idle` | no connection, no setup, no waiting time |
  | `connecting` | no usable connection, a setup is running |
  | `direct` | the preferred connection is direct |
  | `relayed` | the preferred connection runs via a relay |
  | `punching` | like `relayed`, and hole punching (12.4) is running |
  | `backoff` | the last setup failed, the waiting time is running |
  | `closing` | the last connection is being wound down (6.6), there is no other one |
- **Reconnecting**: The waiting time between attempts to the same peer grows
  exponentially (1 s, 2 s, 4 s … at most 5 min) with ±20 % randomness. After a success
  it starts again at 1 s. It starts after a failed setup, not after the end of a
  connection. While it runs, the manager does not dial this peer: whoever needs the peer
  gets the error `backoff` with the remaining time at once, without network traffic; if a relay
  did not connect at the last attempt, the error also names its reason (12.3, since 0.133). New
  hints lift it (since 0.101): an address of the application that was not part of the last
  attempt, a record of the peer with a higher `seq`, or a network change (since 0.109). Every
  connection to this peer also ends the waiting time, no matter which side dialed. A
  cancellation by the application, the stopping of the node and `limit` do not count as a
  failed setup.
- **Retrying calls**: `nodeCall` retries exactly once and only after `421` (6.4), because
  then the handler certainly did not run; the retry goes over another connection. Open calls
  of a broken connection end locally with `502` (5.1) and are not retried: The manager does
  not know whether the handler ran. That decision is up to the application, e.g. according
  to `"idempotent": true` in `$describe` (7.2).
- **Permanent peers** (since 0.102): The manager establishes the peers from `connect.keep`
  (11.4, peer ID or ticket whose addresses are hints) at start and keeps them. If the
  connection ends and there is no other one, it re-establishes it after 1 s ±20 %, and at once
  only after the end of the other node (`$goaway`, reason 0) (since 0.120; before that at once
  also after reasons 2 and 4, and then it dialed without a pause if the other side took every
  new one for a duplicate). `$goaway` because of a limit (reason 3) counts as a failed setup;
  after it, the manager re-establishes the connection as soon as the waiting time is over.
  Nobody has to ask. Relays from `relay.use` are kept by the node as long as it holds a
  reservation with them (12.3); the connection of the reservation comes from the manager, and
  if it goes away (`$goaway`, e.g. as a duplicate connection after 5.2), the node reserves
  again at once over the preferred one. All other connections are created on demand and close
  after the idle timeout (9.2).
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
  punching (12.4) on its own, provided that `"nat": {"punch": true}` and
  `"connect": {"punch": true}` apply. Only the initiator triggers it, so that the two sides do
  not both punch at the same time. If the connection via the relay goes away in the meantime,
  the attempt does not count. If it fails (3 attempts), the node waits 30 min with this peer,
  after every further failure twice as long up to at most 24 h, without randomness. For a
  permanent peer that stays connected via the relay, the next try comes on its own once this
  time is over, for others with their next connection via a relay. A network change and a
  success with the peer reset the waiting time. Behind symmetric NAT, a node thus tries it
  about once a day per peer after the first day.
- **Switching off** (since 0.102): With `"connect": false` the manager searches for no
  addresses, not in the DHT either (which the node otherwise keeps running, 2.4): it takes an
  existing connection or dials only the hints of the application. There are no permanent peers
  then, and it does not trigger hole punching on its own. Waiting times, limits, `$goaway` and
  the reservations at relays (12.3) still apply.
- **Network change** (since 0.109): The node reads the addresses of its interfaces every
  30 s, without network traffic. A change is a different set of addresses (the order does
  not count) that still holds at the next reading, or the loss of all direct connections
  over the network within 5 s (at least two, without `$goaway`). Then: a new own record with
  a higher `seq`, even with the same addresses; re-check the reachability immediately (12.2,
  until then `unknown`); publish to pkarr again; publish in the DHT again if the addresses have
  changed (2.4); waiting reservations at relays at once, with the shortest waiting time; reset
  all waiting times (including those of hole punching and of the mDNS search); re-establish
  permanent peers at once, even alongside an open connection. **Exception** (since 0.168, PLANUNG QU4j):
  If the node itself has dialed the open connection over QUIC, it first sends `$ping` on it. If the other side
  answers within 5 s, the connection goes on over the new way (3.2), and nothing is re-established; the same
  with every other connection it has dialed over QUIC, such as the one to the relay: the `$ping` shows the other
  side the new way at once. mDNS responses state the current addresses anyway. Existing connections stay as long as they are alive; the new ones replace
  them according to 5.2. Whatever is switched off stays silent. So that a flapping network does
  not trigger a chain of reconnects, the node acts at most once per hold-off period: 60 s after
  a change, doubled with each further one up to 30 min, after another 30 min without a change
  60 s again.
- Limits in section 9.2 (concurrent attempts, attempts per target IP).

### 12.2 Checking reachability

A node SHOULD know whether others can reach it directly, and publish only addresses
that work.

1. **Port mapping**: The node MAY ask the router for a port forwarding via UPnP-IGD,
   NAT-PMP or PCP. Since 0.76 (PLANUNG D7) only with `"portMapping": true` (off by
   default, because it changes the router) and only via UPnP-IGD: external port = own
   listening port, duration 1 h, renewed after 30 min, searched again 5 min after a failure,
   deadline 5 s per request. The external address is a candidate for the check (E2) and
   enters the record only after the dial-backs. On shutdown the node deletes the
   forwardings (`stop_node` in Rust, `CloseNode` in Go, `close` in TS; `alligator run` on
   Ctrl+C), for at most 5 s in total: also those for which the router has not answered or has
   named no usable external address, but no port that it has refused (since 0.123, PLANUNG
   PM6), because that one may belong to another machine. NAT-PMP and PCP later: A.3 lacks a
   Rust library for this, and the standard libraries do not provide the router's address. Port
   mapping applies only to IPv4 (since 0.79, PLANUNG J4): For IPv6 the node does not ask the
   router for an opening (no PCP pinhole, no UPnP-IGD `AddPinhole`), because it opens the port
   to the whole Internet and hole punching behind an IPv6 firewall usually succeeds (12.4);
   whoever needs a node to be permanently reachable opens the port in the router by hand. If the
   node listens for QUIC, it also asks for a forwarding for that UDP port (since 0.168); the
   external address is a candidate, too. With
   `dht` the node also asks for a forwarding for the UDP port of the DHT (since 0.128, 2.3),
   except with `"mode": "client"`. It does not count as an address; `inbound` (2.4) shows
   whether it works.
2. **`node.nat.observed`** (ID 59, kind 0, `[]` → `multiaddr / null`): returns the
   address from which the caller's connection comes, as the node sees it:
   `/ip4/…/tcp/…` or `/ip6/…/tcp/…` (IPv4 in IPv6 as `ip4`), over QUIC with `/udp/…/quic-v1` at the
   end (since 0.167); over the local transport `null`. Over WebSocket the address of the TCP connection, behind a proxy from
   `ws.trustedProxies` `null` (port unknown, 3.1). With arguments `400`.
3. **`node.nat.dialback`** (ID 60, kind 0, `[multiaddr]` → `bool`): The called node
   dials the address with its own identity and attempts a handshake to
   the caller's peer ID (in profile pq with retrieval of the static key, 4.1),
   deadline 5 s. `true` if it succeeds; it then closes the probe immediately without
   calling anything.
   - Only `ip4` or `ip6` with `tcp` are allowed, at a node with bit 6 in the HELLO (4) also with
     `udp` and `quic-v1` (since 0.168), otherwise `ERROR 400` (no DNS: the name could point somewhere else).
   - It dials an address for QUIC from a fresh port, never from the one it listens at (since 0.168). The caller's
     router may know that one from the open connection already and let it through, but not others.
   - The called node MUST refuse (`ERROR 403`) if the IP of the address is not the IP
     from which the call comes; over the local transport always. Otherwise the method
     could be misused to have other people's machines dialed.
   - At most 8 tests per minute and caller (until 0.167: 4), the same address at most once, and
     at most 4 at the same time in the node (9.2), otherwise `ERROR 429` (0.72: a node with IPv4
     and IPv6, with TCP and QUIC or with several ports needs several tests per helper). Counting happens only after the checks; `400` and `403`
     consume nothing.
4. The node asks at least 3 different peers. The majority decides:
   **public** (publish direct addresses), **private** (reserve a relay,
   publish the relay address) or **unknown** (both). In detail (0.72, PLANUNG E1–E5):
   - **Helpers** are connected peers whose manifest contains `node.nat.dialback`, one
     per peer ID. The node checks as soon as there are 3 helpers for the first time, then every
     30 min, after the result `unknown` already after 5 min, after a network change (12.1)
     immediately. Without connections it asks nobody (0 bytes).
   - **Candidates** (at most 8): the public TCP addresses of its own record and
     every public IP from `node.nat.observed` with every own TCP port of the same
     family on which the node listens (the observed port belongs to the outgoing
     connection and does not count; family since 0.79, PLANUNG J6). After them the same for QUIC with
     its own UDP ports (since 0.168), at most 8 together.
   - The node asks all helpers (at most 8) for `node.nat.observed`. For each candidate,
     up to 3 helpers call `node.nat.dialback` at the same time (deadline 10 s), and only those
     that see it from the candidate's IP; the others would answer with `403`. Only helpers with bit 6
     in the HELLO (4) check candidates for QUIC.
     If fewer than 2 helpers see it from this IP, the candidate is not checked (since
     0.79, PLANUNG J5: a node with IPv4 and IPv6 is connected to some helpers over one
     family and to others over the other). 2 times `true`: reachable; 2 times
     `false`: not reachable; otherwise undetermined. Errors do not count. A `true` counts only if,
     since the question, a handshake of this helper has really arrived at one of the node's own
     ports of the same transport (for a TCP address over TCP or WebSocket, for a QUIC address over
     QUIC), not over a relay (since 0.172, per transport since 0.174): otherwise two helpers that lie
     could make a node behind NAT give up its relay. State: `public` if a candidate for TCP is
     reachable; `private` if at least one was checked and all checked ones are not reachable;
     otherwise `unknown`. Candidates for QUIC count towards `private` only if none for TCP was
     checked, and never make a node `public` (since 0.168): browsers, TypeScript and networks
     without UDP would not get there. Even then reachable addresses for QUIC are in the record,
     next to those over the relay.
   - **Record**: without `announce`, the previous addresses minus the unreachable ones,
     plus the reachable candidates (at most 16). With `announce` the record stays
     as configured. `admin.status` shows `reach` and `addresses` (Appendix C).

The `node.nat.*` methods may be called by every admitted peer (8.10), without a right of its
own; likewise `node.dht.info` (2.4, since 0.128), `node.invite.renew` (2, since 0.86),
`node.devices.*` and `node.invite.gone` (2, since 0.94) and `node.key.sync` (2.6, since 0.156);
`node.devices.*`, `node.invite.gone` and `node.key.sync` check the caller themselves. A node offers
`node.nat.*` as long as `"nat"` in `node.json` does not switch them off (11.4: entirely
with `false` or individually with `observe`, `dialback`, `punch`); otherwise they are missing
from the manifest (`404`). The switches only control what the node offers and does itself; it
may always ask others for its own address. Up to 0.70 they were called `nat.*` and `relay.*`;
since 0.64, however, only names with `admin.` and `node.` belong to the node (7.1), so all
methods from 12.2–12.4 carry the prefix `node.` (PLANUNG N1).

### 12.3 Relay

A publicly reachable node MAY serve as a relay if `node.json` contains
`"relay": {"serve": true}` (11.4); otherwise the three methods are missing (`404`). Default IDs
63, 64 and 65 (61 and 62 are for `node.nat.punch` and `node.nat.sync`).

| Method | kind | Arguments | Items or result |
|---|---|---|---|
| `node.relay.reserve` | 2 | `[]` | Items: `[conn-id: uint, from: peer-id]` for each connection request; the call stays open as long as the reservation is valid |
| `node.relay.connect` | 3 | `[target: peer-id]` | Items in both directions: `bstr` with the bytes of the inner connection |
| `node.relay.accept` | 3 | `[conn-id]` | as `node.relay.connect` |

```
A                                   Relay                                   B
│                                     │◀───────── CALL node.relay.reserve ──│  (reservation for B, the call stays open)
│                                     │── ITEM [0, B] ─────────────────────▶│  (reservation confirmed)
│── CALL node.relay.connect [B] ─────▶│                                     │  (looks for the reservation of B)
│                                     │── ITEM [7, A] ─────────────────────▶│  (request from A, conn-id 7)
│                                     │◀────── CALL node.relay.accept [7] ──│  (joins the two calls)
│── ITEM bstr ───────────────────────▶│── ITEM bstr ───────────────────────▶│  (passed on unchanged)
│◀═════════════ inner connection, encrypted end to end ════════════════════▶│
```

- The relay joins the two duplex calls and passes the items on unchanged.
  The items of a duplex call together form a **byte stream** in the sense of
  section 3. Over it runs a **complete inner Alligator v2 connection** with
  its own handshake (A is initiator), PQ protection and padding. The relay sees only
  encrypted bytes, their sizes and times, and who is connected with whom.
- **Reservation**: one per peer ID; a new one replaces the old one, which ends with `DONE` (result
  `null`), likewise after 1 h (9.2). The node renews it. The **first item**
  `[0, peer ID of the holder]` confirms the reservation (since 0.74); conn-id 0 never occurs
  otherwise.
- If the target has no reservation or does not accept within 10 s,
  `node.relay.connect` ends with `ERROR 503` and the text `no reservation` or `not accepted`;
  to oneself with `ERROR 400`.
- `node.relay.accept` accepts only a request to one's own reservation, and only once;
  otherwise `ERROR 404` (does not reveal whether the number exists).
- **Forwarding**: Items MUST be `bstr`, otherwise `ERROR 400`. If one side ends (`DONE`
  of its input, cancellation, error, connection gone), the other ends too: normally with
  `DONE` and `null`, otherwise with `ERROR 503`.
- **Byte stream**: The sides cut their bytes into items of at most 16 KiB. An
  **empty `bstr` ends one direction** (half-close like FIN in TCP), so that graceful
  close (6.6) also works over the relay. Whoever has sent their end and received that of
  the other side closes their input with `DONE`. The relay passes empty items on. A
  cancellation of the call, in contrast, is a hard end: whatever the relay has not passed on
  yet may be lost. Whoever has just sent something therefore ends its own direction first
  (since 0.116, PLANUNG AE2).
- **Inner connection**: The target accepts it like one over TCP (limits from 9.2,
  admission, rights, audit), but without an IP address and without the trust of the local
  transport: `node.nat.observed` answers `null`, `node.nat.dialback` `ERROR 403`.
  Liveness (4) applies inside as well as outside.
- `node.relay.*` needs a right at the relay (e.g. `right_prefix("node.relay.")`), because a
  relay costs bandwidth. For dialing, `right("node.relay.connect")` is enough. An invitation
  (2) brings no right at the relay with it: without one of its own, the invited side reaches a
  node that is reachable only via this relay only as a guest (below).
- A node uses only relays from its configured list (13.2). A relay
  stores no connection logs, only counters without peer IDs (13.3).
- A node behind NAT SHOULD send TCP keepalives on the connection to the relay
  (recommended every 60–120 s) so that the NAT mapping does not expire. This costs about
  80–160 KB per day, only for this connection.
- **Relay address** in the address record:
  `<multiaddr of the relay>/alg-relay/<peer ID of the relay>`, with the multiaddr protocol code
  `0x300003` (private use). The target is the peer ID of the record.
- Overhead per inner packet: about 25 bytes (item header and outer frame).

**Using relays** (since 0.74, PLANUNG U1–U8):
- `node.json` lists under `"relay": {"use": [...]}` at most 4 relay addresses (11.4).
  The node holds a reservation at each of them as long as it is not considered **public**
  (12.2: in the states `private` and `unknown`); if it becomes public, it ends them.
  If several addresses name the same relay, it is one reservation, which counts for all of them; the
  connection for it comes from a race between them (12.1, since 0.167). Before that the node held one of
  its own for each, and they replaced each other.
- The connection for this comes from the connection manager (12.1, since 0.102): an open one
  to this relay or a new one (peer ID from the address, own tokens from `held/` with
  `node.relay.reserve` and `node.relay.accept`). If the reservation ends after 1 h, through
  replacement or because the connection says `$goaway`, it reserves again immediately, over
  the connection that is then the preferred one; after errors (including `403`) after 10 s,
  then doubling the delay up to 5 min, each with ±20 % randomness.
- It treats accepted connections like incoming ones over TCP; `admin.peers` shows
  `relay` as the address.
- **Record**: Without `announce`, the direct addresses (12.2) are followed by the addresses of the
  relays with a held reservation, at most 16 in total. With `announce` the
  record stays as configured.
- **Dialing** via a relay address: connection to the relay, `node.relay.connect` with the
  peer ID of the target, inside it the inner connection. Several inner connections share the
  connection to the relay; it is closed only if it was opened specifically for this (12.1).
  The dialer passes its own tokens for the relay.

**Guests** (since 0.125, PLANUNG RF1–RF8): With `"relay": {"serve": true, "guests": true}`,
peers without a right may also briefly connect via the relay. This way even someone who has
only the text of an invitation reaches the inviter. The operator switches this on explicitly
(default `false`), because the relay then carries traffic of strangers.

- A guest may use only `node.relay.connect`, plus `node.nat.observed` if the relay offers it:
  it needs its public address for hole punching (12.4). `node.relay.reserve` and
  `node.relay.accept` still need a right. In closed mode both apply before admission (8.10).
  Over the local transport there are no guests. Whoever comes with a replaced `appKey` is not one
  either (2.6).
- **Without a manifest**: A peer that is not admitted does not get the manifest (8.10) and
  cannot look up the ID of a method. A relay with guests therefore sets `features` bit 3 (4).
  The bit guarantees: `node.relay.connect` has the ID 64, `node.nat.observed` (if offered) the
  ID 59. The dialer then takes these IDs, otherwise those from the manifest as before. A guest
  does not learn what else the relay offers. Such a node rejects a method of its own with ID 59
  at startup.
- **Limits** for guests are in 9.2. Peers with the right do not count there and never lose a
  place to guests. Every attempt counts, also one without a reservation: a guest can find out
  whether a peer with a known peer ID currently has a reservation, and this slows down such
  probing.
- **Afterwards**: If hole punching succeeds, the invited side no longer needs the relay.
  Otherwise (for example with symmetric NAT) it has only short connections as a guest. If one
  ends, the connection manager establishes a new one on the next call if the application passes
  the addresses from the invitation along (12.1). For permanent traffic it needs a right of its
  own at the relay.
- The target does not agree separately: it is then reachable like a node with a public address,
  protected by the closed mode and the limits from 9.2.

**Reasons** (since 0.125, also without `guests`): If a relay does not connect, the error of the
dialer says why. The texts are the same in all implementations, and accepting an invitation (2)
passes them on as `503`:

| Text | When |
|---|---|
| `relay lets no guests through` | `403`; or the relay does not set bit 3 and does not answer until it closes the connection after the admission deadline (8.10) or the handshake times out after 10 s |
| `relay busy` | `429` |
| `peer not at the relay` | `503` with `no reservation` or `not accepted` |

Of several failed addresses, a wrong static key counts first (4.1), then such a reason, then
everything else.

The reason applies until the next attempt is running (since 0.133): whoever tries once more
during the waiting time after the failed setup (12.1) gets the same reason, also when accepting
an invitation. If the next attempt fails because of something else, it is gone.

### 12.4 Hole punching

If both peers are behind NAT, they first connect via a relay. Over the inner
connection they then try a direct one; the connection manager starts this on its own
(12.1, since 0.108):

1. A calls `node.nat.punch` at B (ID 61, kind 0, `[[* multiaddr]]` → `[* multiaddr]`):
   A sends its candidates, B answers with its own. A measures the round-trip time `RTT` while doing so.
2. A sends `node.nat.sync` as `NOTIFY` (ID 62, kind 4, `[]`). B immediately dials all
   candidates of A, A waits `RTT/2` and then dials all of B's; deadline 5 s. That is for TCP;
   over QUIC only A dials ("Over QUIC" below).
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
- Both methods without a right like the other `node.nat.*` (12.2), but only over a
  connection without an IP address (relay); over TCP or QUIC `403`. Offered by nodes with `"nat"` and `punch`
  on (default) and at least one address to listen on for TCP or, with bit 6 in the HELLO (4), for QUIC. With `"punch": false` the node
  does not attempt hole punching itself either (error "not ready" („nicht bereit“)).
- **Candidates**: at most 8 per side and transport, only `ip4`/`ip6` with `tcp` or for QUIC: the own listening
  addresses (for `0.0.0.0`/`::` those of the interfaces) and every observed
  public IP (12.2) with every own port. Without multicast, link-local, unspecified
  addresses and port 0; **loopback only if the node itself listens only on loopback**, so that
  nobody can make a node dial its local services. An empty list, more than 8
  entries for one transport or other forms give `400`.
- **Limits**: per caller at most 3 `node.nat.punch` per minute, in the node at most 4
  running attempts, otherwise `429`. `node.nat.sync` is valid only within 10 s after the
  last `node.nat.punch` of the same caller over the same connection, otherwise it is
  discarded.
- **Triggering** (since 0.108): The connection manager triggers it on its own (12.1). An
  application can also do it itself, with `nodeHolePunch` (TS), `HolePunch` (Go) or
  `node_hole_punch` (Rust) for a connection via a relay. It then sets
  `"connect": {"punch": false}`, so that the two do not try the same peer at the same time.
  `admin.peers` shows the direct connection as `out`. A running node establishes the
  connection via the relay with its own identity and its own tokens (`node_dial`, `NodeDial`,
  `nodeDial`, since 0.76); `admin.peers` shows it as `out` too.
- **Both know their public IP** (B since 0.76, PLANUNG D5): If a side has no observed address yet, it asks
  up to 3 connections with `node.nat.observed`: A before it calls `node.nat.punch` (deadline 5 s), B before it
  answers that (deadline 2 s). Otherwise a side behind NAT would lack the candidate through which the other one
  reaches it. After 1 min it asks again (since 0.168): routers change ports.
- `node.nat.sync` is a `NOTIFY` and, like all `node.nat.*`, needs no right; this applies
  to `NOTIFY` too (8.5). Found in 4b.6: Previously B silently discarded the `sync` because the
  authorizer rejected it, and never dialed.
- If a node listens on `0.0.0.0`, it listens only over IPv4 (in Go `tcp4` instead of `tcp`;
  `tcp` listens on both there and reports `[::]`, then the IPv4 candidates are missing); on
  `::` only over IPv6 (since 0.79, `IPV6_V6ONLY`, also without hole punching, 11.4).
- On Windows, `SO_REUSEADDR` on the listening socket allows other local
  programs to occupy the same port. The node therefore sets it only with `punch` on;
  the Noise handshake protects the connections anyway.

**Over QUIC** (since 0.168, PLANUNG QU4i): There, listening and dialing share one UDP port (3.2). So a connection
from the own listening port to another peer, such as the relay, already shows the address and the port that the
router has assigned. That is why it also succeeds behind routers that change the port, as long as it stays the
same for all targets.
- A sends addresses for QUIC only to a B with bit 6 in the HELLO (4), and B names its own only if A has sent some.
  Other nodes answer them with `400`. In the list they come before those for TCP.
- Candidates: first the observed public addresses with their port, but only of connections that leave from the
  listening port, then as above the listening addresses and every observed public IP with every own port.
- **Only A dials**, all addresses of B from its listening port, `RTT/2` after `node.nat.sync` as before. From
  `node.nat.sync` on, B sends a packet from its listening port to every address of A every 200 ms until A is
  connected directly, for at most 5 s. These packets open its router for A. They have 16 random bytes, and the
  top two bits of the first one are 0: so they are not QUIC (3.2), and a DHT at the same port throws them away,
  because its packets have other lengths (2.1).
- **TCP follows 250 ms later**, on both sides, if both sides have addresses for QUIC; otherwise it begins at once.
  B leaves it out if A is connected directly by then. The first complete handshake wins as above.
- A connection made this way mostly does not survive a change of A's public address: B's router lets in only the
  old one. Then 12.1 ("Network change") applies.

**Dial-only mode** (since 0.77, PLANUNG X1–X7, only for TCP): If an implementation cannot share a port
between listening and dialing (TS: `node:net`, verified with Node 24 on Windows:
`EADDRINUSE`; `reusePort` exists only for listening and not on Windows),
it dials from its own free port X without a listener, a new one per attempt:
- Before `node.nat.punch` (as A) or before answering it (as B), it establishes from X a
  probe connection to a helper: to the relay of the connection, otherwise to a peer that
  it dialed itself over TCP (at most 3, deadline 2 s). There it calls
  `node.nat.observed` and closes the probe; the answer is the public address of X. The probe
  sets `features` bit 2 (4, since 0.120), otherwise it would displace the connection with the
  reservation at the relay (5.2).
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
  Only public ones go into the record (12.2); ULA is `lan` (2).
- Privacy addresses (RFC 8981): Outgoing connections use the source address that the
  system chooses, usually the temporary one; the helpers see the same one, and the node dials
  from it during hole punching (it binds only the port). If it changes, 12.1 "Network change" applies.
- Mixed candidates: Each side dials every candidate of the other side from its address
  of the same family (or from X); if it has none, it skips the candidate. The first connection with
  a complete handshake wins, regardless of family. In dial-only mode TS searches for X on
  `::`, so that the port is free in both families.
- No automatic opening of the firewall (12.2). If it drops everything incoming, it stays
  with the relay.

With symmetric NATs (e.g. many mobile networks) hole punching usually does not succeed;
it stays with the relay. Implementations that cannot do it use only the relay and
answer `node.nat.punch` with `404`. With port mapping (12.2), a node behind a
suitable router is directly reachable even without hole punching.

### 12.5 Load balancing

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
- **Command** (0.66): `alligator node call <method> [arg…] --balance` balances across several
  nodes: each `--node node.json` (local), each `--target` file from `node connect` and
  `--peer …`; without any, the remembered target. Options `--mode cost|roundRobin|key`,
  `--key`, `--needs json`, `--idempotent` and `--repeat n`. Instead of a call, `--candidates`
  shows the ranking (peer, tier, `cost`, `f`, `open/max`, free CPU, RAM and bandwidth) and the
  omitted providers with the reason. A node that is not reachable is reported and omitted; if
  none is reachable, the command ends with an error. The values appear only in the output and
  are stored nowhere (13.2). **Groups** (0.95): `--group a,b` adds an inner list to
  `must.groups` (comma = one of them; repeated = and), e.g.
  `--group org:klinik-nord,org:klinik-sued --group zone:de`. The connections get an authorizer
  with the roots from `--root <root-id|file.id>` (repeatable) and from the `roots` of each
  `--node` file; if all of these files set `trustGroupsFrom`, their union applies, which can be
  restricted with `--trust-groups-from <root-id|file.id>` (repeatable). Without a root and with
  groups in the needs, the command reports that groups cannot be checked; with more than one
  root without a restriction, it names the roots that confirm groups. `--candidates` shows the
  column `groups` (`?` not checkable, `–` none), `node status` the groups from `admin.status`.
- **App** (0.67): For a method, the app shows on request the candidates across all
  connected nodes, ranked as in a balanced call, with free values, rough
  hardware, `cost` and RTT as well as the omitted nodes with the reason. Toggles for
  `important` and custom needs (JSON) replace the needs from `$describe` only for
  this view and the next call. "Call balanced" („Verteilt aufrufen“) (kind 0, by waiting time or
  round robin) names the node that answered; calling directly remains the normal case.
  Every candidate and every node card with `node.load.*` is colored by utilization:
  used is `1 − free/equipment` (CPU and GPU in %, RAM against `hw.ram`, bandwidth against
  `hw.net.up`) and `open/max`; below 50 % green, below 80 % yellow, otherwise red; the
  bottleneck among `important` (and always `open`) decides. The app polls every 5 s and keeps
  only the last value, no history (13.2). **Zones** (0.95): The app's connections check groups
  against the roots that the app itself has created or unlocked (it remembers their IDs), not
  against `admin.roots.ls` of the connected node, because that would mean trusting the very
  node one wants to check. Every candidate shows its groups, zones (`zone:…`) separately, and
  as the reason "group missing" („Gruppe fehlt“) or "not checkable" („nicht prüfbar“) (the app
  knows no root). Fields "Groups (must)" („Gruppen (muss)“) and "Groups (preferred)" („Gruppen
  (bevorzugt)“) (comma = one of them, semicolon = and); when signing a token, a field "Zones"
  („Zonen“) (sets `group("zone:…")`); the node card shows the zones from `admin.status`.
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
  not below 0, rounded down to 10 % of `hw.net.up`. **Limits of a container** (since 0.152): If a
  control group (cgroup v2) limits the process on Linux, for example in Docker, Kubernetes or systemd, what
  it leaves is what counts. `cpu` is then the free share of the allowed cores (`cpu.max`, `cpu.stat`), `ram` the
  limit without what is in use (`memory.max`, `memory.current` without `inactive_file`), both at most as much
  as the machine really has free. The tightest limit of the process's own group and the groups above it applies;
  vectors in `vectors/cgroup.json`. Without a limit and with cgroup v1, the whole machine counts as before.
  What a node cannot measure, it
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
  (13.1). Therefore a node reports `node.load.*` only if it explicitly offers it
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
    satisfied now: The caller evaluates it with the facts `peer(provider)`, `node(own ID)`,
    `time(now)`, without `method`, `kind`, `arg` and without `access.datalog`, with the policy
    `allow if peer($p), holder($p);` and the limits from 9.2. An expired token or one
    restricted to methods therefore proves nothing. The result per provider is the union over
    its tokens, sorted. Never counted are statements by the provider (`$describe`, `hw`,
    `load`, `node.json`, record), local group rights and tokens that the caller itself holds.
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
     d    = 50 ms / min(8, max(0.05, f))                       ; estimated duration of a call
     f    = min over r in "important" of power(r)           ; the bottleneck decides
     power("cpu") = cpu/100 × cpu.score/100
     power("gpu") = gpu/100 × gpu.score/100                 ; best suitable GPU, without: 0
     power("ram") = min(1, ram / needs.ram)                 ; without needs: ram / 8192
     power("net") = min(1, net / needs.net.up)              ; without needs: net / 10240
     ```

     Without `"important"`, `["cpu"]` applies; with 100 points this is the formula from 0.8.
     If `load` is unknown, `power("ram") = power("net") = 0.5` applies. The need for RAM or
     `net.up` is the larger of `must` and `should`. The caller counts `open` itself as well
     (its own open calls at the provider) and takes the larger value of its own count and the
     report, because reported values are always somewhat outdated. Reports older than 30 s
     count as unknown (then `cpu = 50`, `gpu = 50`, 100 points). For streams with a lot of data
     (kind 1–3) the caller additionally prefers the provider with which it last measured the
     highest throughput.
  3. **Measure instead of believing**: The caller SHOULD keep, per (provider, method), the actual
     duration until `DONE` as a moving average (the first value is the start,
     after that `new = old + 0.2 × (measurement − old)`). From 5 measurements on it replaces
     `d`. A provider that reports too much capacity is thus rated correctly after a few calls;
     the upper limit of 8 for `f` limits the advantage until then.
  4. **Draw two at random**, weighted by `max(0.05, f)`, and take the one with the smaller
     `cost`. The randomness prevents all callers from overrunning the same "best" provider at
     once. In detail (so that implementations can be checked with vectors): sort the providers
     of the best tier by peer ID bytes; the first random number u₁ ∈ [0, 1) draws the first, u₂
     draws the second among the rest (the provider at which the running sum of weights exceeds
     u × total weight); on equal `cost` the first wins. If there is only one, it is taken.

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

### 12.6 Port forwarding (since 0.153)

Programs that do not know Alligator (SSH, a database, a web server in the home network) can be reached over
an Alligator connection: encrypted, also through NAT and over a relay, and only with the right to it. The
node at the target names targets under `forward` in its `node.json` (11.4), e.g.
`"forward": {"ssh": "127.0.0.1:22"}`. Without an entry the method is missing (`404`), and nothing is open.

| Method | kind | Arguments | Items or result |
|---|---|---|---|
| `node.forward.open` (standard ID 93) | 3 | `[name: tstr]` | items in both directions: `bstr` with the bytes of the TCP connection; result `null` |

```
Program          Caller                                Node                   Target "ssh" (127.0.0.1:22)
│── TCP ───────────▶│                                     │                       │
│                   │── CALL node.forward.open ["ssh"] ──▶│── TCP ───────────────▶│
│── bytes ─────────▶│── ITEM bstr ───────────────────────▶│── bytes ─────────────▶│
│◀───────── bytes ──│◀─────────────────────── ITEM bstr ──│◀───────────── bytes ──│
```

- **One TCP connection is one call.** The node opens a new connection to the target for it. The caller
  MAY send bytes before it is up; they then wait at the node (6.3).
- **Names only**: The caller gives a name, never an address; otherwise it would get into the whole network behind
  the node. An unknown name gives `ERROR 404` `no such target`. A DNS name in the target is resolved anew for
  every call.
- **Right**: as for every method (8.5), e.g. `right("node.forward.open")`, which holds for all targets of the node.
  A token SHOULD name the target: `check if method("node.forward.open"), arg(0, "ssh")`. A right with a
  prefix that matches also covers the forwarding.
- **While it runs**, the node MUST keep checking the right, with the same decision as for the call
  (8.5): at the latest 2 s after a change to roots, scopes, local rights of groups or revocations, otherwise
  at least every 10 s. If it is missing, the forwarding ends with `ERROR 403` and an entry `forbidden` in the
  audit log, and the node closes the connection to the target. A decision that was checked for too long (8.5) ends
  nothing. This way an expired token works at most 70 s longer (cache from 8.5), a revoked one 2 s, as soon as
  the node knows the revocation (8.8).
- **Bytes**: Items are at most 16 KiB; anything other than `bstr` gives `ERROR 400` (7.2). An **empty `bstr`
  ends one direction** (like FIN in TCP, 12.3), and so does the end of the input (`DONE`, 6.2). Once both
  directions have ended, the result is `null`. The node reads from the target only what it may send (6.3), and
  takes from the caller only what the target accepts.
- **Errors**: If the target cannot be reached, the call ends with `ERROR 503` `target not reachable`; if the
  connection to the target breaks, with `ERROR 503` `target connection lost`. If the caller cancels or the
  Alligator connection ends, the node closes the connection to the target hard. The caller MUST show its program
  an end with an error as a broken connection (RST) and not as a normal end: otherwise the program would take
  incomplete data for complete.
- **No idle period** while both directions are open: an SSH session may be silent for hours. The
  node SHOULD send TCP keepalives to the target; if the caller is gone, its connection ends (4). The other
  limits are in 9.2.
- **The target sees only the node**, often as `127.0.0.1`, and not who calls. Some programs ask for no
  password from there; then only the token protects them. The right does not replace the login of the target, and
  tools SHOULD point this out when they check `node.json`. Who opened a forwarding and when is only in the audit
  log with `log.access` (9.3), without the name of the target.
- **On the caller's side** every program on its computer can use a port that listens there. A tool therefore
  listens only on `127.0.0.1` or `::1`, on another address only when told to and with a warning. Without a port
  it works over standard input and output (`ProxyCommand` of SSH).
- TCP only.

## 13. Privacy

What is “compliant” with the GDPR or the Swiss FADP (DSG) is not a protocol but the
**operation** of a network: whoever operates it is the controller and governs purpose, legal basis
and the information given to data subjects. Alligator v2 is built so that it helps with this: data
protection by design and privacy-friendly defaults (Art. 25 GDPR, Art. 7 FADP), security of
processing (Art. 32 GDPR, Art. 8 FADP), and tools for access, erasure and notifications. This
section is a technical assessment, not legal advice.

### 13.1 Personal data in the protocol

| Data | Relation to a person | Where |
|---|---|---|
| Peer ID | pseudonymous; personal data as soon as a device is assigned to a person | handshake, tokens, logs, records |
| IP addresses | personal data | connections, address records, logs, `node.nat.observed`, `admin.peers` |
| Tokens | peer ID with groups and rights | token cache, `$token` |
| Audit log | who was rejected when and with which method, invalid tokens, errors of the connection and redemptions of invitations; successful connections and calls are not in it. Peer ID as a pseudonym, for connections the IP address | every node, `audit/` (9.3, 11.4) |
| Audit log: accesses (since 0.147) | who connected when and who called which method when, without arguments and results. Peer ID as a pseudonym, for connections the IP address | only nodes with `log.access`, `audit/access/` (9.3, 11.4) |
| Revocations | indirectly attributable to a holder | all nodes (8.8) |
| Address records | peer ID, IP addresses, points in time | cache, `$lookup`, pkarr |
| Redemptions of invitations (since 0.84) | peer ID, note, time | `invites/<id>` (2, 11.4) |
| Own devices (since 0.94) | peer ID and root ID of the operator's devices, whether lost; in addition waiting reports, also to contacts and about them | `invites/devices` (2, 11.4) |
| Origin of the node's own tokens (since 0.86) | peer ID of the inviting node and its devices, time | `held/<token-ref>.from` (11.4) |
| Exclusions from the network (since 0.155) | who is excluded from the network or readmitted, only as a hash of the peer ID or of the invitation root, with time; in addition peer ID or root ID of whoever has renewed, and through whom the renewal came, also only as a hash. Of dropped renewals only who is excluded on whose word, both as a hash. Whoever knows the peer IDs can match the hashes | `renewals.key` (2.6), at every node of the network |
| Who is being excluded (since 0.156) | peer ID, time, whether already done | `renewals.todo` (2.6), only at the node that excludes |
| Settings | peer IDs, names and tickets with addresses that the operator enters | `node.json`: `peers`, `connect.keep`, `relay.use`, `dht.bootstrap`, `roots`, `trustGroupsFrom` (11.4) |
| Failed connections | peer ID, addresses tried, number of failures; since 0.167 also until when TCP begins before QUIC with this peer | connection manager, only in memory (12.1, 12.4) |
| Counters for limits (named since 0.132) | IP address (IPv6 as /64) and points in time: who connects, fetches static keys, asks the DHT, wants to go over the relay as a guest or sends a wrong code with `$invite` (over a relay its peer ID), and where the node itself dials (also DNS name). With peer ID, IP address and port: who calls `node.nat.dialback` or `node.nat.punch`. Only with peer ID: whose calls were checked for too long (8.5, since 0.150) | every node, only in memory (9.2) |
| DHT: contacts (since 0.128) | peer ID, IP address and port of the servers that the node knows; every participant of the network learns them. Since 0.136 also who of them has taken the node's own entry | table, `dht.cache`, memory (2.2, 2.4) |
| DHT: entries for others (since 0.128) | address records, encrypted and under keys that change daily; readable only for those who know `appKey` and peer ID. In addition the IP address from which an entry came, for the limits per address | store of the servers (2.1, 2.2) |
| DHT: requests (since 0.128) | IP address of the asking node and blinded target; a server also names its peer ID, a client does not | every server asked, without a log (2.3) |
| DHT: checks with `verify` (since 0.129) | verified peers: peer ID, tokens, end; failed checks: peer ID and address, plus number and time per IP address (IPv6 as /64) | only in memory (2.3) |
| Mainline DHT (since 0.142) | IP address of the node, target of every request; in the entry the node's own addresses, encrypted and under keys that change daily, readable only for those who know `appKey` and peer ID | every node asked, **strangers and worldwide** (2.5) |
| Mainline DHT: contacts (since 0.142) | IP addresses and ports of nodes of strangers with their random ID; no peer IDs | table and `mainline.cache` (2.5, 11.4) |
| Relay | who is connected to whom and when | relay (12.3) |
| Load reports | utilization and equipment of a device (coarse classes, no model names) | `node.load.*` (12.5) |
| Language with `$describe` (since 0.146) | language of the person who looks at the methods, e.g. `de-CH` | only at the node asked, which does not store it (7.2) |
| Contents of calls | arbitrary, a matter for the application | always encrypted in transit |

### 13.2 Defaults

A node MUST start with these values; deviations MUST be configured explicitly:

- closed mode (8.10), metadata level 1 (5.3), profile `pq`;
- **pkarr off** and **own DHT off** (2, 2.1): the node deposits its record by itself neither at
  a relay nor in a DHT;
- **Mainline DHT off** (2.5, since 0.142): without `mainline`, no UDP packet and no DNS
  question goes out for it. As long as it is on, command and app say that strangers worldwide
  see the IP of the node, and warn about a short `appKey`;
- **mDNS off** (since 0.100): neither answer nor ask until `mdns` turns it on (11.4);
  on the LAN a query reveals whom someone is looking for, an answer that the node is there;
- **relays only from a configured list** (12.3), no automatically discovered relay;
- load reports off; when switched on, only to authorized peers (12.5);
- providers' groups (12.5) only live: no log, no disk, not passed on, like load reports. A group
  name describes a role or a location, not a person, but attached to a peer ID it is a piece of
  metadata. A node shows its tokens, and therefore also the zone, only to those that it dials itself
  and to those that are admitted at it (8.7, since 0.175); before that, everyone who knows the
  `appKey` could read them. Separate, narrow zone tokens (8.4) reveal only the zone to these too. A
  gateway that forwards must itself comply with a zone; a root gives it the zone token only then;
- pseudonymous logs (13.3), **accesses not in them** (`log.access` off, 9.3, since 0.147): a
  node records who called what when only on explicit request;
- `$describe` without a language, unless a person looks at the methods (7.2, since 0.146);
- the admin API (11.1) only for tokens that name its methods; `admin.peers` shows peer IDs and IP
  addresses, not pseudonymized.

### 13.3 Retention periods and pseudonymous logs

| Stored | Period |
|---|---|
| Audit log | 30 days; IP addresses in it truncated after 7 days (IPv4 to /24, IPv6 to /48). Adjustable with `log` in `node.json` (11.4, since 0.147) |
| Audit log: accesses (since 0.147) | like the audit log |
| Token cache | until the token expires |
| Address records | until they expire (2) |
| Redemptions of invitations | until their token expires or until revocation (11.4) |
| Own devices | without a period, also after the loss of a device (2) |
| Waiting reports | until they are delivered or finally rejected (2) |
| Origin of the node's own tokens | as long as the token in `held/` |
| Exclusions from the network (since 0.155) | from 365 days after the exclusion they no longer go into any new renewal; with the next one after that they go away (2.6) |
| Who is being excluded (since 0.156) | until 365 days after the exclusion, waiting until then |
| Settings in `node.json` | until the operator changes them |
| Failed connections | until the next successful connection or the restart; that TCP begins before QUIC (since 0.167), 30 min; only in memory |
| Counters for limits (9.2, since 0.132) | as long as they limit something, after that at most 1 min; only in memory. The limit lasts 1 s for new handshakes, requests to the DHT (2.3) and calls of a peer that were checked for too long (since 0.150; if the checks take long, four times as long as they do, 9.2); 1 min for `store` in the DHT and attempts of guests at the relay (12.3); 1 min from the last counted attempt for fetches of static keys, the node's own connection attempts (also for checks of the DHT, 2.3), `node.nat.dialback` and `node.nat.punch`; 10 min from the first wrong code for `$invite`. The candidates from `node.nat.punch` are valid for 10 s (12.4) |
| DHT: contacts | `dht.cache` 7 days after the last answer; in the table as long as they answer (2.2, 2.4); who has taken the node's own entry, until the next publishing, at most 25 h |
| DHT: entries for others | until they expire, normally 1 h, at most 26 h; only in memory (2.2) |
| DHT: requests | no logs; counters per IP address like "Counters for limits" (2.3) |
| DHT: verified peers with `verify` (since 0.129) | peer ID and tokens at most 24 h, failed checks (peer ID, address) until the next successful one, at most 10 000; their number per IP address until 1 h after the last one (since 0.131); only in memory (2.3) |
| Mainline DHT (since 0.142) | contacts: `mainline.cache` 7 days after the last answer, in the table as long as they answer. Nodes of strangers keep the node's own entry for about 2 h after the last publishing; it cannot be taken back (2.5) |
| Cache of static ML-KEM keys | 90 days after the last connection |
| Revocations | until the entry's `until` field (8.8) |
| Relay | no connection logs, only counters without peer IDs |
| Load reports | are not stored |
| Manifests | no period (no personal data) |

- **Pseudonymous logs**: peer IDs do not appear in clear text in the log, but as
  `BLAKE2s-128(key = log-key, peer-id)`: BLAKE2s with key parameter (RFC 7693),
  16 bytes of output, over the binary peer ID (`vectors/audit.json`). The `log-key` is a
  random value (32 bytes) that exists only on the node and changes every 30 days, also with
  another period; an old key is deleted when its successor is older than `keepDays` (default 30
  days; by then the logs of its period are gone). Whoever looks for a particular peer ID
  (access request, investigation) computes its hash with the existing keys.
- **IP addresses** in the log: IPv4 with dots, IPv6 as per RFC 5952 (lower case, no leading
  zeros, the longest run of at least two zero groups as `::`), IPv4 in IPv6
  (`::ffff:a.b.c.d`) as IPv4, without zone. Truncated: `a.b.c.0/24`, or the first three
  groups with `::/48` (e.g. `2001:db8:1::/48`).
- Periods count from the time of the entry: truncated when it is older than `ipDays` (default 7
  days, with 0 already when writing), deleted when it is older than `keepDays` (default 30
  days). A daily file (11.4) is deleted when its whole day is older than `keepDays`.
- An implementation MUST enforce the periods itself (deleting at start and at least
  daily, even if nothing new is written; the libraries check hourly whether the last
  cleanup was 24 h ago). An operator MAY shorten them with `log` (11.4); extensions MUST be
  configured explicitly: for more than 30 days the operator needs a reason, such as a
  regulation. A new period applies from the next start on: a shorter one then deletes what is
  older, a longer one brings nothing back, neither deleted entries nor truncated addresses.
- **Counters for limits** (since 0.132): A running node MUST remove, at least once per minute,
  the entries that no longer limit anything, even if nobody gets in touch any more. This
  changes nothing about the limits: whoever is currently throttled stays so.

### 13.4 Access and erasure

The admin API (11.1) has three methods for this:

| Method | kind | Arguments | Result |
|---|---|---|---|
| `admin.privacy.export` | 0 | `[peer-id]` | `privacy-export` (Appendix C): everything the node stores about this peer ID |
| `admin.privacy.log` | 2 | `[peer-id]` | all entries in the audit log about this peer ID, in case they do not fit into one response (since 0.147) |
| `admin.privacy.delete` | 0 | `[peer-id]` | `privacy-delete` (Appendix C): what was deleted, and how much remains until the end of the period or in the operator's settings |

- **Scope**: tokens with the peer ID as `holder` (ascending by token-ref), entries in the
  audit log, open connections (`peer-info`) and the static ML-KEM key, insofar as the node
  has them; since 0.84 the redemptions of invitations (`invites/`, 2: `id`, note, time,
  expiry); since 0.128 with `dht` the contact in the table and `dht.cache` (address and time of
  the last answer), since 0.136 also as a server with the node's own entry. A reservation at
  the relay (12.3) lives only in its open call and is in the access result with its connection.
- **Further parts** (since 0.130):

  | Part | Content |
  |---|---|
  | `devices` | the entry of the peer as an own device (`invites/devices`): root ID, whether lost |
  | `reports` | waiting reports **to** the peer (`to`) or **about** it (`about`): its access is to be revoked (`revoke`), it is lost, to be reported to an own device (`lost`) or to a contact (`gone`) |
  | `from` | every `held/<token-ref>.from` that names the peer, as inviting node, as its device or as lost: in full, ascending by token-ref |
  | `config` | every entry in `node.json` that points to the peer, with the path as in 11.4 (`peers.anna`, `connect.keep[0]`) and value, in the order `roots`, `trustGroupsFrom`, `peers` (by name), `connect.keep`, `relay.use`, `dht.bootstrap` |
  | `records` | the address record in the cache: addresses, time (`seq`) and expiry in ms |
  | `attempts` | failed connections (`dial`) and hole punchings (`punch`) in a row, plus the addresses tried; since 0.167 `tcp-until`, as long as TCP begins before QUIC with this peer (12.1): until when, in ms |
  | `renewals` | renewals of the `appKey` (2.6, since 0.155): whether the peer is excluded (`out`: `true`) or readmitted (`false`) and since when, otherwise `null`, since when it has been waiting for that (`waiting`, since 0.156), otherwise `null`, and the times of the renewals that it has signed (`signed`) and that count on its word (`passed`, since 0.156, in addition the times of the exclusions from dropped ones that are here on its word) |
  | `revocations` | number of known revocations for blocks of the stored tokens of the peer |
  | `dht-verify` | only with `dht`: what `verify` (2.3) keeps about the peer: until when it counts as verified (`until`, `null` = it is not) and the addresses at which a check has failed (`failed`); empty without `verify` and without a check |

  A root points to the peer if it has the same Ed25519 key or is the invitation root of its
  entry under `devices`. The node reads `node.json` anew on every call; if the file is
  unreadable, both methods fail, the erasure before it removes anything.
- **New stores**: Every new store with personal data MUST go into both methods. It also belongs
  in 13.1 and 13.3. In every library a test is a reminder of this as soon as a new store is
  added.
- **Log**: the node searches for the entries via the pseudonym with **every** existing
  log-key (13.3), thus also in the previous period. The access result shows the entries as
  stored, with the pseudonym. A result has at most 65 519 bytes (5), which is about 1000
  entries. That is why `log` names only the most recent ones with which the whole access result
  has at most 60 000 bytes, and `log-total` the number of all; `admin.privacy.log` delivers all
  of them as a stream (since 0.147). Before that, the access request failed with `ERROR 500` as
  soon as there were too many.
- **Erasure**: tokens (store and authorizer), the static key and, since 0.130, also the address
  record and the failed connections are removed immediately. The node keeps its own address
  record, `$lookup` answers with it (2). Redemptions of invitations (since 0.84) are first
  revoked by the node as by `admin.invites.revoke` and then removed from the records; the
  revocations are counted once under `retained.revocations`. All entries in the audit log
  (every kind serves security, 9.3) and the revocations remain until the end of their period
  (13.3); the result states their number, `log-until` (most recent entry plus `keepDays`, in
  ms) and the revocations for blocks of the deleted tokens. Open connections stay open, but
  without tokens.
- **What the operator removes themselves** (since 0.130): The method does not delete own
  devices, waiting reports, `.from`, exclusions (since 0.155) and entries in `node.json`, it
  counts them under `retained` (`devices`, `reports`, `from`, `renewals`, `config`). The protection after the loss of a device (2) and
  the operator's settings depend on them: removed silently, contacts and other devices would no
  longer learn of the loss, and a device reported as lost would be admitted again via `.from`.
  The operator decides individually: a token of the node's own goes away with its `.from`
  through `admin.tokens.remove`, an entry in `node.json` in the file, a root also through
  `admin.roots.remove`; `admin.invites.lost` blocks an own device, its entry stays. Reports go
  away as soon as they are delivered or finally rejected.
- **DHT** (since 0.128): The erasure takes the contact out of the table, `dht.cache` and the
  servers with the node's own entry (2.4, since 0.136) and forgets that it is verified, with
  its tokens for that, and the failed checks (2.3, since 0.129). `dht` is 1 if any of this was
  there (since 0.130). The contact can come back as soon as its node gets in touch; whoever
  does not want that switches `dht` off there. The access result does not name entries that the
  node stores for others: it does not know to whom they belong and cannot read them. They
  expire by themselves (13.3).
- **Mainline DHT** (since 0.142): Both methods name and delete nothing there. The contacts are
  nodes of strangers with random IDs; none belongs to a peer ID. The node keeps the addresses
  of a peer that was found only for that one connection setup.
- **Erasure is not revocation**: whoever still has a token presents it again on the next
  connection, and the node stores it anew. Access is ended by a revocation (8.8); access
  requests and erasure concern only stored data.
- The access result is itself personal data: it is delivered only via the admin API.
- `alligator privacy export <peer-id>` or `delete` executes this on all nodes of a
  network and summarizes the results.
- Tokens SHOULD NOT contain real names, email addresses or other direct identifiers of
  persons (8.3). Names belong in the admin's directory, not in the network.

### 13.5 Records of processing, notifications, other countries

- **Records of processing activities**: `alligator privacy report [<folder>…]` (implemented
  since 0.147) creates an overview from the configuration of the nodes: which data, on which
  nodes, for how long, to whom (relays, pkarr, servers of the DHT, with `mainline` nodes of
  strangers worldwide). It serves as a basis for the records under Art. 30 GDPR or Art. 12
  FADP.
  - The command only reads `node.json`, the node does not have to be running; it creates
    nothing and asks nobody. A folder is that of a node, of a service or a project, then all
    nodes of its networks are in it. Without a folder, the one you are in applies, in a project
    the whole project.
  - Every line from 13.1 and 13.3 that applies to the node is in it, the periods of the log
    with the values set. If something is switched off but still on the disk (accesses,
    invitations, contacts of a DHT), it is in it nevertheless.
  - What only the operator knows is a named gap: controllers, purpose, legal basis, data
    subjects, contents of their methods, who is behind the recipients, other countries,
    protection of the machines.
  - Never in it: keys, `appKey`, tokens, whole tickets, peer IDs and names from `node.json`; of
    an address only host and port.
  - `--json` prints the same for programs: `{v: 1, nodes: [{path, network?, service?, mode,
    profile, data, recipients, off}], apps, open}`.
- **Personal data breaches**: handling an incident (9.4) includes checking whether personal
  data is affected. Under the GDPR, a notification to the supervisory authority is due
  within 72 h (Art. 33), under the FADP as quickly as possible (Art. 24). For this, the admin
  lists affected peers and time periods from the logs.
- **Other countries**: relays and pkarr relays may be located abroad; the Mainline DHT (2.5) is
  worldwide, and who sees the IP addresses there cannot be chosen. An operator therefore
  chooses relays deliberately (13.2) and documents this in the records of processing
  activities. The own DHT (2.1) belongs in them too: every server of the network sees the IP
  addresses of the asking nodes, and a network can have servers in several countries.

---

## Appendix A: Implementation plan

### A.1 Open decisions (proposals)

| Item | Proposal |
|---|---|
| Transport | **decided (0.87):** TCP and local transport, plus WebSocket (3.1; TLS only where necessary) and QUIC (3.2; Go and Rust, since 0.167 in the node, still in progress) |
| Privacy | **decided (0.9):** defaults, retention periods, pseudonymous logs, access and erasure (section 13) |
| Relay, NAT traversal, load balancing | **decided (0.8):** Alligator v2's own building blocks (section 12) |
| Load balancing by equipment | **decided (0.10):** CPU, GPU, memory and network with `must`/`should`/`important` and measured duration (12.5) |
| XX fallback | later |
| Profile `pq` | **decided (0.4):** default profile, implemented as phase 1b directly after `classic` (section 4.1) |
| Languages | **decided (0.4):** JS, Go and Rust from the start, all three in every phase; interop matrix 3 × 3 |
| JS variant | **decided (0.9):** TypeScript without a build step during development (Node ≥ 26 runs `.ts` directly, tests and examples run from `src/`); the npm package ships JavaScript with `.d.ts`, because Node.js does not remove types under `node_modules` (since 0.103: `npm run build` with `tsc` to `dist/`, by itself when packing); for browsers the types are removed at publishing time, without a bundler (since 0.93: `npm run build:browser` with `stripTypeScriptTypes` from `node:module`; only the reached files of the `@noble` packages, which an import map resolves) |
| PQ authentication, hybrid roots | **decided (0.5):** now instead of in v3 (4.1, 8.11) |
| Metadata level | **decided (0.5):** level 1 as the default (5.3) |
| Administration | **decided (0.6, 0.53):** `alligator` as a command line in Rust (previously TypeScript); UI as a desktop app with Tauri and React that uses the Rust library directly; admin API (11) |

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
   revocations with `until`, retention periods and pseudonymous logs (13.3).
   Plus the first `alligator` commands: create a root, issue, attenuate and revoke
   tokens (11.2, 11.3).
   Then **phase 3b**: admin API (11.1) including local transport in all three
   implementations, schemas in `$describe` (7.2), commands `alligator node …`;
   access and erasure (13.4), `alligator privacy …` (13.5).
4. **Addresses**: peer ID text form, Multiaddr, address records (with `static-ek`), tickets,
   `$lookup`, mDNS with blinded ID, encrypted pkarr entries;
   connection manager (12.1) and load balancing (12.5).
   Before that the **common command `alligator`** (✅ 0.52, in Rust ✅ 0.53):
   `alligator run [node.json]` starts a node in Rust, Node.js or Go (`--engine`),
   `alligator root|token|ticket|node …` administers it;
   offline commands with the root key and commands to running nodes remain separate
   subcommands. Then **liveness at three levels** (✅ 0.70)
   (4: keepalive per transport, deadlines per call with `ERROR 504`, `$ping` only with
   open calls), and only then connection manager and load balancing (✅ 0.63–0.67).
   Then **phase 4b, NAT** (PLANUNG 67; 4b.1 ✅ 0.71, 4b.2 ✅ 0.72, 4b.3 ✅ 0.73, 4b.4 ✅ 0.74, 4b.5 ✅ 0.75, 4b.6 ✅ 0.76 with
   port mapping and test environment in Docker, 4b.6b ✅ 0.77 hole punching in TS, 4b.6d ✅ 0.78 hole punching and NAT help individually switchable, 4b.6c ✅ 0.79 IPv6 behind a router firewall, without automatic opening, 4b.7 ✅ 0.80 measurement, phase 4b accepted): port mapping, `node.nat.observed`, `node.nat.dialback`, relay,
   hole punching (12.2–12.4). Tested with Linux network namespaces and NAT
   (endpoint-independent and symmetric).
   Then **phase 4c, invitations** (PLANUNG 68; 4c.1 ✅ 0.81 format, 4c.2 ✅ 0.82 scope of the
   roots, 4c.3 ✅ 0.83 invitations at the inviter, 4c.4 ✅ 0.84 redemption, 4c.5 ✅ 0.85
   confirmation and counter-invitation, 4c.6 ✅ 0.86 renewal, 4c.6b ✅ 0.94 own devices, 4c.9 ✅
   0.116 measurement, phase 4c accepted, 4c.10 ✅ 0.125 guests at the relay): invitation QR code
   with ticket without `static-ek` and one-time code, redemption over the connection
   (`$invite`), token from the invitation root only with the rights of the invitation (PLANUNG
   10.7). Then **phase 4d, own DHT** only for one's own network (blinded keys, encrypted
   records, UDP without handshake, off by default; PLANUNG 20.3 and 69; 4d.0 and 4d.1 ✅ 0.121
   keys and formats; 4d.2 ✅ 0.122 table and store; 4d.3 ✅ 0.126 UDP service; 4d.4 ✅ 0.128
   search, publishing, start contacts; 4d.5 ✅ 0.129 protection with tokens and separate paths;
   4d.6 ✅ 0.134 acceptance in Docker; 4d.7 ✅ 0.136 acceptance in Kubernetes; 4d.8 ✅ 0.142
   Mainline DHT as a client, off by default). Independently of this, **phase 4f, connection
   manager** (12.1, PLANUNG “Phase 4f”; 4f.1 ✅ `$goaway` and `421`, 4f.2 ✅ pool in the node,
   4f.3 ✅ 0.100 finding addresses, 4f.4 ✅ 0.101 waiting time and limits, 4f.5 ✅ 0.102 permanent
   peers, 4f.6 ✅ 0.108 direct instead of relay, 4f.7 ✅ 0.109 network change, 4f.8 ✅ 0.120
   acceptance in Docker, 4f.9 ✅ 0.111 inclusion in this specification).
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
   Plus the **WebSocket transport** for pure browser apps without Tauri and networks that only
   let HTTP(S) through, also as camouflage via TLS on port 443 (specified in 0.87: 2 and
   3.1; steps WS.1–WS.9 in PLANUNG, section “WebSocket transport” (WebSocket-Transport)). Later,
   together with QUIC (phase 7), **WebTransport** (HTTP/3) as a second browser transport;
   WebSocket remains where WebTransport is missing or UDP is blocked.
6. **Measurement** of its own traffic (A.4), plus load tests across languages
   (byte budget with large items, many connections).
7. QUIC in Go and Rust (3.2, in progress; since 0.167 nodes listen and dial over it, since 0.168 with hole punching). Later: XX fallback, WebTransport for browsers.

### A.3 Libraries

Verified:

- JS `@noble/curves` 2.x: `ed25519.utils.toMontgomery(pub)` and
  `ed25519.utils.toMontgomerySecret(seed)` yield matching X25519 keys.
- JS `@noble/hashes` (`blake2s`, `hmac`) and `@noble/ciphers` (`chacha20poly1305`)
  are sufficient for an own Noise implementation.

Used (with “later”: only planned):

| Purpose | Go | Rust | JS |
|---|---|---|---|
| Noise | `github.com/flynn/noise` **v1.1.0** (IK, BLAKE2s; no HFS; main branch marks `DH25519` as deprecated) | `snow` (split keys via `dangerously_get_raw_split()`) | own implementation with noble |
| CBOR | **own codec as per 5.4** (cross-check in the test with `github.com/fxamacker/cbor/v2`) | own codec as per 5.4 | own codec as per 5.4 |
| Ed25519 → X25519 | `filippo.io/edwards25519` **≥ v1.1.1** (`BytesMontgomery`; older versions: CVE-2026-26958) | `ed25519-dalek` 3.x (`to_montgomery`) | `@noble/curves` |
| BLAKE2s | `golang.org/x/crypto/blake2s` | `blake2` | `@noble/hashes` |
| Multiaddr | **own subset as per 2** (no library, decided 2026-12-21) | own subset as per 2 | own subset as per 2 |
| mDNS | **own implementation as per 2** (no library, decided 2026-12-21) | own implementation; `socket2` for `SO_REUSEADDR` (already in the lockfile via `tokio`) | own implementation (`node:dgram`) |
| pkarr (optional) | **own implementation as per 2** (no library, decided 2026-12-21; relay client only, no own DHT), `net/http` | own implementation with own HTTP/1.1 client (only `http://`, until TLS in phase 5); `chacha20poly1305` (already in the lockfile via `snow`) | own implementation, `fetch`; plus an in-memory relay (`servePkarrRelay`) for tests and own networks |
| Own DHT (2.1, since 0.121) | **own implementation** (no library): day keys with `filippo.io/edwards25519`, packets with `golang.org/x/crypto/chacha20poly1305` | own implementation: `curve25519-dalek` and `ed25519-dalek` with the feature `hazmat` (signing with a scalar of its own), `chacha20poly1305` | own implementation: `@noble/curves`, `@noble/ciphers` |
| Mainline DHT (2.5, since 0.142) | **own implementation** (no library, client only) with the building blocks of the own DHT; SHA-1 from `crypto/sha1` | own implementation; `sha1` 0.11 as with WebSocket. Only for the acceptance in Docker the library `mainline` 8.0.1 (MIT), in a program outside the workspace | own implementation; SHA-1 from `node:crypto` |
| Async | – | `tokio` | – |
| Biscuit | `github.com/eclipse-biscuit/biscuit-go/v2` v2.2.3 (Datalog v3.0 only) | `biscuit-auth` 7.0.0 | `@biscuit-auth/biscuit-wasm` 0.7.0 (WASM) |
| ML-KEM (pq) | `crypto/mlkem` (standard library from Go 1.24; `mlkemtest` for vectors from 1.26; `NewDecapsulationKey768(seed)` for derivation from `d ‖ z`) | `ml-kem` | `@noble/post-quantum` (`ml_kem768.keygen(seed)`) |
| ML-DSA-65 (roots) | `crypto/mldsa` (standard library) | `ml-dsa` 0.1.3 (RustCrypto, without default features, with `alloc`; `ExpandedSigningKey::from_seed(ξ)`, `sign_deterministic`, `verify_with_context`) | `@noble/post-quantum` (`ml_dsa65`; context and deterministic signing verified) |
| Argon2id, XChaCha20 (root file) | `golang.org/x/crypto` | `argon2`, `chacha20poly1305` | `@noble/hashes`, `@noble/ciphers` |
| Port mapping (UPnP, NAT-PMP) | **own subset** (UPnP-IGD) over `net`, `net/http` (since 0.123), `github.com/jackpal/go-nat-pmp` (later) | `igd-next` (since 0.76) | **own subset** (UPnP-IGD) over `node:dgram`, `node:http` (since 0.123) |
| Sockets for hole punching | `net.ListenConfig`/`net.Dialer` with `Control` | `socket2` | `node:net` |
| WebSocket (3.1, since 0.87) | **own subset** over `net/http` (`Hijack`), `crypto/sha1`, `encoding/base64` | **own subset** on `tokio`; `sha1` 0.11 (RustCrypto, family of `sha2`), own Base64 | **own subset** over `node:http`/`node:net`, `node:crypto`; in the browser the built-in `WebSocket` |
| TLS for `/tls/ws` (3.1, since 0.87) | `crypto/tls`, the system's certificate store via `crypto/x509` | `rustls` 0.23 (without default features, `ring`, `std`, `tls12`) with `tokio-rustls` 0.26, `rustls-platform-verifier` 0.7, `rustls-pki-types` 1 (since 0.91, PLANUNG WS.7); `ring` comes in via `rustls`. Since 0.23.48 `rustls` marks the `ring` provider as deprecated because it has no post-quantum key exchange in TLS; the Noise handshake inside it has one in profile `pq` | `node:tls`; in the browser, the browser |
| QUIC (3.2, since 0.159) | `github.com/quic-go/quic-go` 0.67; pace with NewReno | `s2n-quic` 1.94 with BBR (plus `s2n-quic-core` and `s2n-quic-platform` 0.94 for the shared port, all three pinned to the exact version); TLS with `rustls` and `aws-lc-rs`. Requires a C compiler | – (`node:quic` is missing in the released programs of Node.js) |
| Root file, QR code, passphrase (command `alligator`) | – | `argon2`, `chacha20poly1305`; QR code own implementation (`qr.rs`); hidden input via the system console, without an additional crate | – |
| Desktop UI (`alligator ui`, phase 5) | – | Tauri 2.13 (feature `tray-icon` for the icon in the notification area; `@tauri-apps/api`, `@tauri-apps/cli`; `tauri-plugin-dialog` 2.9 for selecting folders and files, called only from the Rust part); installers with NSIS 3.13 via the Tauri bundler (downloads NSIS on the first build); updates, autostart and job object own implementation without additional crates | React with function components and hooks, Vite as a build step for the UI only |
| UI controls | – | – | Fluent UI v9 (`@fluentui/react-components`, `@fluentui/react-icons`) |
| Editor (Datalog, `node.json`, arguments) | – | – | Monaco (`monaco-editor` 0.58.0), loaded only when opened, editor and JSON only; local in the installer, without network. `dompurify` pinned to 3.5.2 via `overrides` (the bundled 3.4.17 has GHSA-qm7q-q8h9-jg8q) |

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
  521 characters, in profile `pq` 8 948 characters (without root key 5 820); revocation (8.8)
  183 bytes and 3 540 bytes respectively.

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
- Fuzzing (step 2.7): Go fuzzes coverage-guided with `go test -fuzz`; TS and Rust use
  a small own mutator with a fixed seed, without additional packages.
  `cargo-fuzz` needs Rust nightly and libFuzzer and runs on Windows only
  experimentally. No bug in 7 targets (CBOR, frames, HELLO, manifest, peer ID,
  state machine, since 0.88 Multiaddr, since 0.121 in all three languages) and since 0.121 in
  three targets for the DHT (message, entry, content of a packet). All three languages decide
  the 1201 inputs from the Go corpus identically (`vectors/fuzz-corpus.json`; if the local
  corpus is missing for a target, `go run ./cmd/fuzzcorpus` keeps its previous entries). Since
  0.145 a target for tokens (`FuzzToken`, only Go) compares the own reading (8.2) with the
  Protobuf library: whatever the pre-check accepts, both read alike (holder, groups, symbols,
  signatures, version). Since 0.156 a target for the content of a renewal (2.6, `FuzzRenewal`), in all
  three languages.
- For a later CI on Linux: race detector (Go), `cargo-fuzz` for Rust, nightly
  10 min per fuzz target and language, then regenerate `vectors/fuzz-corpus.json`
  (`go run ./cmd/fuzzcorpus`).
- Rust uses `ed25519-dalek` 3 and `curve25519-dalek` 5 (`to_montgomery`,
  `is_small_order`). All three languages reject non-canonical keys by re-encoding
  and comparing, because the libraries accept them when decoding.
- ML-KEM: deterministic keys from `d ‖ z` are identical in all three languages
  (Go `NewDecapsulationKey768`, Rust `ml-kem` 0.3 `from_seed`, JS `ml_kem768.keygen`).
- Interop phase 2 (step 2.8): `node interop/run.ts` checks in all 18 combinations source
  and sink with 10 000 items, duplex, `notify`, cancellation and 100 cancelled streams (no
  handler is left hanging), the slow reader (the sender stops exactly at the credit window,
  nothing is buffered) and 65 concurrent calls; against every server with raw frames the credit
  violation (`ERROR 400`), exactly one `ERROR 499` after the cancellation, the same ID
  afterwards without mixed-up frames, and the limits for connections from 9.2 (10 handshakes/s
  and 16 connections per IP). Runtime about 2 min.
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
  64 000 possible facts runs into the time limit there, in Rust and JS into the facts limit
  (8.5). A first call in JS broke a time limit of 50 ms under load (parallel tests).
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
- Audit log (9.3, 11.4, 13.3) in all three languages with the same bytes against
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
- Without rights with the default deadline: no manifest, closed after 9997–10 022 ms (measured
  at the peer from the end of the handshake, plus the runtime).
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
- Fixed and not in `node.json`: size of the token store (10 000), rate of the audit log
  (100/s), query interval of the revocations (15 min).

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
- `admin.privacy.export` and `.delete` (13.4) in all three languages: peer with two
  tokens and one forbidden call, access request, one token revoked, erasure (2
  tokens, 1 revocation remains), afterwards 403 on the same connection; erasure repeatable.
  Revocation IDs taken directly from the protobuf, equal to those of the Biscuit libraries.
- `alligator-admin node privacy export|delete` against nodes in JS, Go and Rust with
  identical lines; after the erasure the admin presents its token again (not a
  revocation).

Verified in code (PLANUNG RF26, 2026-12-24), the same in all three languages
(`privacy-stores.test.ts`, `privacy_stores_test.go`, `privacy_stores.rs`):
- A peer is in every store of a node: the access result names each one, the erasure says what
  is gone and what remains. After that no file of the node names the peer ID, except the
  counted ones.
- A failed connection is in the access result with its address and is gone after the erasure.
- A test reads the source code: every place that writes files and every table by peer ID, bytes
  or text must be in its list with a reason. It sees only fields and named types, no tables
  that a function keeps to itself.
- Failed checks of the DHT per IP address are forgotten 1 h after the last one, the contact
  with its pause is not (since 0.131). `vectors/dht-check.json` gives the same answers with and
  without this forgetting.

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
- Found and fixed: B discarded `node.nat.sync` (authorizer on `NOTIFY`, 12.4); B behind
  NAT did not know its public IP (12.4, D5); Go listened on `0.0.0.0` over both
  protocols and lost the IPv4 candidates (12.4); a node in closed mode
  disconnected its own connection to the relay after 10 s (8.10); `alligator run` did not
  delete the forwarding on Ctrl+C (12.2).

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
  (12.4).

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

Verified in code (phase 4c, step 4c.10, 0.125, 2026-12-23), guests at the relay (12.3) in the
same environment (`node interop/docker-nat.ts invite`, now 69 scenarios, PLANUNG "Erledigt
4c.10"), in both profiles. The relay runs in Go, Rust and TS:
- Without any right at the relay, redeeming via a relay with `guests` succeeds; after that B
  calls the methods of the invitation, also for longer than the admission deadline (10 s). With
  hole punching B ends up direct and no longer needs the relay: calls continue after it has
  been stopped.
- Bytes at B from reading the invitation to the first call: 4.3 to 4.9 kB in `classic`, 36.2 to
  36.7 kB in `pq`; with a right of its own 7.2 to 9.2 and 50.1 to 52.1 kB, because token and
  manifest are then added. Up to the first direct call via R 7.7 to 9.2 and 39.4 to 44.4 kB.
- Without `guests` B names the reason after 10.0 to 10.2 s (admission deadline at the relay).
  If A is not at the relay, B learns this immediately with a right of its own.
- A fifth guest from the same address gets `relay busy`, a peer with the right still gets
  through, even if the attempts of the guests are used up. After 256 KiB the connection of a
  guest ends, likewise after 180 s; a new call establishes it again.
- Five failed attempts of a guest (used up, wrong, expired) block, over the relay, only further
  wrong codes. Over a direct address they also block a valid one.

Verified in code (PLANUNG RF17, 2026-12-24), the same in all three languages, only on
`127.0.0.1` (`guests.test.ts`, `guests_test.go`, `guests.rs`): whoever accepts an invitation
twice in quick succession gets the reason of the relay both times, with and without `guests`.

Verified in code (phase 4c, step 4c.9, 0.116, 2026-12-23), acceptance of phase 4c in the Docker
environment from 4b.6 (`node interop/docker-nat.ts invite`, PLANUNG "Erledigt 4c.9"): 54
scenarios, all green, in TS, Go and Rust and both profiles. A invites and sits behind a NAT
with a reservation at R (Go); B sits behind another NAT, has at the relay only
`right("node.relay.connect")` and otherwise knows only the text of the invitation. Measured
from reading the invitation to the response of the first allowed call; the node of B is already
running. Bytes on the wire at B, with IP and TCP headers, both directions. "Until direct": a
new node that starts hole punching by itself, up to the first direct call. "Port forwarding": A
is directly reachable, without a relay. Middle one of three runs each, one after the other,
Rust with optimization.

| A (invites) → B | Relay `classic` ms / bytes | Relay `pq` ms / bytes | until direct `classic` / `pq` ms | Port forwarding `classic` ms / bytes | Port forwarding `pq` ms / bytes |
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

- Length: via the relay 182 characters (`classic`) and 291 (`pq`), with port forwarding 118 and
  172; the limit is 300. One address per invitation.
- Via the relay 9 to 89 ms and 7.3 to 8.9 kB in `classic`, 13 to 156 ms and 50.3 to 52.5 kB in
  `pq`. This includes fetching the static key of A over a connection of its own (4.1).
- Up to the first direct call 10 to 159 ms in `classic`, 16 to 223 ms in `pq`; via R 9.3 to
  13.1 kB and 47.0 to 55.0 kB, directly to A 3.4 to 4.4 kB and 18.6 to 19.9 kB.
- With port forwarding 4 to 65 ms and 3.8 to 4.9 kB in `classic`, 6 to 116 ms and 29.9 to 31.7
  kB in `pq`.
- The times are mainly computing time: the network in the container has almost no transit time,
  in real networks the round trips are added. Pairs with TS are slower; TS ran in a new process
  per scenario.
- After that B calls only the methods of the group, everything else `403`. Used up, expired and
  wrong codes: `403` `invite`; the same peer gets its token again. After 5 failed attempts via
  a relay `429` for all peers via this relay, also with a valid code (since 0.125 only for
  wrong codes, 9.2); over the direct address it continues.
- With symmetric NAT everything stays with the relay and works.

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
- Library hook: it sees B with peer ID, note and groups; after the yes, B immediately calls the
  group. B again: no second question. No gives B `403` `invite`, the use remains.
- Admin API with a short waiting time (0.4 s and 1.5 s): without an answer `403` and audit
  exactly `declined <id>`; `admin.invites.pending` shows the waiting redemption with peer,
  `.confirm` with a foreign peer ID gives `404` `no waiting redemption`, with a broken ID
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
- `vectors/schema.json`: `admin.invites.pending`, `.confirm` and `.accept` with `back` (now 25
  descriptions).
- Interop (`interop/invite.ts`), all 9 pairs in both profiles, 162 checks: in addition
  `back-groups` without the bit ignored, `confirm` with `mutual` via `pending` and `confirm`, A
  calls `node.load.get` at B with the counter-token (`admin.status` `403`), declining gives B
  `403` `invite`, `back` with wrong holder `400`.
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
flags 2^53, `https` link with the invitation in the path or in the query). In Rust every
generated invitation, written in upper case, fits into a version 10 QR code (error correction
M); the longest (`pq` with relay) has 291 characters.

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
- Rust part of the app, test `files_over_streams`: 100 000 bytes as kind 1 in four chunks
  (result 100 000), the same file as kind 3 there and back into a file (identical), items
  instead of a file, kind 2 with 5 500 bytes into a file, missing input file as an error
  without a call; saving and loading bytes, above 60 KB `fileTooBig`.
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
- `alligator run --engine rust|node|go`: Rust in-process (`run_node`), Node.js via
  `@alligator/core/bin/node`, Go via `alligator-node` (`RunNode`); all three tested with
  `node status`, `node methods`, `node call` (schema error → 400).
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
  `alligator run [node.json]`: node from `node.json` via `runNode` (TS) with admin API on all
  `listen` addresses, local transport, mDNS and pkarr as configured, plus methods of its own
  from modules (until 0.114). Output: peer ID, addresses, local path, discovery; errors in
  handlers go to stderr; Ctrl+C or SIGTERM closes connections and listeners.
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
  23 cases for opening with all seven errors; since 0.155 with the key of the day).
- Interop with a test relay on 127.0.0.1 (no public relays, no DHT):
  every server publishes, every client finds it and calls `echo`
  (18 combinations); per server once without `--dial-loopback` (loopback discarded) and
  with a wrong `appKey` (since 0.155 it finds nothing, before that `decrypt`).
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
  unreadable ones deleted (13.3, 11.4). Tested with mock timers (JS) and broken files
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
  `ticket show <ticket|file> [--qr]`; without `--addr` the listen addresses except
  `0.0.0.0`/`::`. QR encoder without a library (`admin/src/qr.ts`), checked against values from
  ISO/IEC 18004 and with an independent decoder in the test.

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
- `admin.config.get` shows all keys from 11.4 except `v`, `seed`, `appKey` and `appKeyFile`.

Verified in code (phase 4f, step 4f.8, 0.120, 2026-12-23), in the Docker test environment with
real NAT (`node interop/docker-nat.ts`, 46 scenarios, plus `idle` for 10 min of idling; PLANUNG
71):
- Finding with only the peer ID (`$lookup`) in all 9 language pairs: connected via the relay,
  then direct without any action. All networks are in one container, so without transit time in
  the network: in the median 6 to 181 ms until `relayed`, 12 to 254 ms until `direct`.
- Symmetric NAT: stays `relayed`, calls work before, during and after hole punching.
- Relay gone for 6 s: permanent peers and reservations are back 0 to 11 s after the restart.
- LAN: with `mdns` direct and never via the relay, without the key no UDP packet.
- New IP: noticed after 59 s, all connections back after 83 to 84 s.
- Idling, 10 min: per held connection only the keepalive of TCP (40 to 80 packets, 2 to 4 KB).
  To the relay `$ping` is added because of the open reservation (8 to 11 KB).

Verified in code (phase 4d, step 4d.2, 0.122, 2026-12-23; PLANUNG 69):
- Routing table and store of the DHT (2.2) in all three languages against 49 sequences of
  events (`vectors/dht-table.json`), among them three long random sequences and IDs with 160
  and 256 bits.

Verified in code (phase 4d, step 4d.3, 0.126, 2026-12-23; PLANUNG 69), only on `127.0.0.1`
under Windows 11:
- UDP service of the DHT (2.3) in all three languages: time window, replay and limits against
  10 sequences of events (`vectors/dht-guard.json`); per language three nodes that find each
  other; change of role; wrong, foreign and repeated packets; closed port and packet that is
  too large.
- `interop/dht.ts`: every language asks nodes from `node.json` in every language (9
  combinations) with `ping`, `store`, `find_value` and `find_node` and reads the entries of all
  three. Measured: request and answer 256/256 (`ping`), 416/1232 (`find_node`, `find_value`)
  and 1232/256 bytes (`store`). Without `dht` the process has no UDP socket, with `dht` one.
- Not checked: Linux and macOS, IPv6 between two machines, `0.0.0.0` and the question of the
  firewall that comes with it.

Verified in code (phase 4d, step 4d.4, 0.128, 2026-12-23; PLANUNG 69), only on `127.0.0.1`
under Windows 11:
- Search, times for publishing and `dht.cache` in all three languages against
  `vectors/dht-search.json`; per language a network with 11 nodes in which everyone finds
  everyone; servers that stay silent, lie or deliver invalid entries; change of day, change of
  role, growing network, access and erasure; forwarding of the UDP port against a simulated
  router.
- `interop/dht.ts` with 12 nodes from `node.json` (4 each in TypeScript, Go and Rust): everyone
  finds everyone and calls everyone, with only the peer ID (132 pairs). The same after one per
  language has restarted with only `dht.cache`, after midnight and one hour later (clock set).
  `metadata: 2` with `dht` starts in no language.
- Per language a client that starts while its start contact is alone: 5 s later it also knows
  the two servers that came afterwards, and finds entries without the start contact (since
  0.131).
- Not checked: Linux and macOS, two machines, real routers, a network with more than 12 nodes.

Verified in code (phase 4d, step 4d.5, 0.129, 2026-12-23; PLANUNG 69), only on `127.0.0.1`
under Windows 11:
- Paths and order of the checks in all three languages against `vectors/dht-search.json` and
  `vectors/dht-check.json`; per language services and whole nodes with tokens: two that check
  each other at the same time, expiry, revocation, pause, new check before the expiry, erasure.
- `interop/dht.ts` with 12 servers (4 each in TypeScript, Go and Rust), 3 of them without the
  right: the 9 with a token know and name only each other, even when asked for the closest ones
  to the others; all of them can search and publish. Three revoked tokens take effect
  immediately, three expired ones at the time in the token (clock set); none comes back.
- In the same place: 12 attackers with the closest IDs to the target name only each other. With
  one path the search ends with them, with three paths it finds the entry, in every language.
- Not checked: Linux and macOS, two machines, checks through a NAT, many attackers with real
  addresses (4d.6).

Verified in code (counters per IP address, 0.132, 2026-12-24; PLANUNG PV19, PV24), in all three
languages (`counter-sweep.test.ts`, `counter_sweep_test.go`, in Rust in the modules and in
`tests/dial_limits.rs`), with a set clock:
- Handshakes per second, fetches of static keys, the node's own attempts per destination IP,
  wrong codes, attempts of guests, requests and `store` of the DHT, `node.nat.dialback`,
  `node.nat.punch`: an expired entry is gone after the cleanup, one still in effect remains.
- The cleanup runs with the listener or the node and ends with it.

Verified in code (phase 4d, step 4d.6, 0.134, 2026-12-24; PLANUNG 69), in a container under
Linux with networks, routers and NATs of its own (`node interop/docker-nat.ts dht`): 21 servers
in three public /24 (7 each in TypeScript, Go and Rust), a relay, two clients each behind a
NAT, attackers:
- All servers start at the same time and after about 7 s find every other one (420 pairs), call
  it with only the peer ID and, after a restart with only `dht.cache`, find each other again
  after about 2 s.
- Two clients find each other with only the peer ID via the DHT, connect via the relay and,
  with endpoint-independent NAT, directly afterwards; with symmetric NAT it stays with the
  relay.
- Nodes with another `appKey` do not get a single packet back.
- 30 attackers from one /24, closer to the target than any server, plus about 100 that aim at
  the buckets of all servers: the entry remains findable for all, even if it goes out only
  during the attack. With `verify` none of them gets into a table.
- Measured, with IP and UDP headers: one search 8–9 requests and 14–16 KB, with 3 paths 18–20
  requests and 31–33 KB; one entry for one day 16 requests and 26 KB; without calls in one hour
  55–81 KB per server and 32–38 KB per client; one check with `verify` 9–10 KB in `classic`,
  41–48 KB in `pq`.
- Behind one NAT 30 clients start at the same time and can be found immediately, with the
  limits per IP from 9.2.
- Not checked: macOS, the real Internet, IPv6 between machines, more than 21 servers.

Verified in code (0.135, 2026-12-24; PLANUNG DX18, DX19, DX20), in TypeScript, Go and Rust:
- A node with few contacts also asks start contacts that it has lost; one with enough contacts
  does so after 1 h.
- A call on a connection that ended with `$goaway` gets `421`, after an abort `502`.
- Whoever says `$goaway` before being admitted immediately gets `421` for waiting calls; if its
  token is still on the way or its `$invite` is running, they run afterwards. A stranger asks
  six times in a row, and no connection stays open at the node.
- Invitations in Docker (`node interop/docker-nat.ts invite`), again all 69 scenarios.
- Go, Rust: the connection waits for a response that has not been sent yet; Go: the node's own
  `$goaway` does not overtake a `CALL`.
- Go: 12 pairs of nodes always call each other at the same moment and disconnect afterwards, 23
  040 calls. Before, about 1 in 100 ended with `502`, and some hung for 10 s. Now none; 11
  ended with `421`.
- In the network of 4d.6, with set clocks: one /24 with 7 of 21 servers is cut off for 90 min,
  both parts continue to work on their own. Connected again, everyone finds everyone within one
  hour.
- In the same place: attackers from four /24 stand in the way. With one path, an entry from
  before is found only by the servers that store it themselves (240 of 600 searches), with 3
  paths by all (600 of 600).

Verified in code (phase 4d, step 4d.7, 0.136, 2026-12-24; PLANUNG 69), in Kubernetes on one
machine (Docker Desktop, one Kubernetes node), one command: `node interop/k8s-dht.ts`:
- 21 servers and 6 clients in TypeScript, Go and Rust, one pod each, `"scope": "lan"`, without
  multicast; as start contact only the name of a headless service (`/dns/<service>/udp/4100`).
  All start at the same time and are ready 7 to 8 s after they were created. After that
  everyone finds and calls everyone with only the peer ID (702 of 702).
- With another or an empty `appKey` no server answers; such nodes find nobody and nobody finds
  them. Without an `appKey` no node starts.
- Three pods deleted and back with a new IP: after 8 to 17 s everyone finds the new address,
  and soon afterwards nobody names the old one any more.
- All 21 servers replaced one after the other (`rollout restart`, about 28 s): clients that are
  searching at that moment can be found again immediately or after at most 1 min, quiet ones
  after 4 to 6 min (2.4, checking).
- Readiness: with a TCP probe the network starts with every setting checked. If it depends on
  contacts in the DHT, it blocks itself if the service names only ready pods or the pods start
  one after the other.
- With `verify` and profile `pq`, every server has verified all the other 20 within 1.8 to 4.3
  s after its start.
- Two networks with the same `appKey` that know nothing of each other become one within about
  one hour (clock set) as soon as a name in `bootstrap` leads to both.
- Measured (IP bytes, 21 servers and 3 clients): one search 8 requests and 13.3 KB. In one hour
  in which nobody searches, 74–136 KB per server (median 117–122) and 67–69 KB per client,
  about 14 KB of that because the service here names the clients too; a service should name
  only servers. The checking (2.4) costs about 20 KB per node.
- In all three languages with a set clock: the owner notices that its servers have lost the
  entry, that one no longer answers and that all contacts are gone; a `ping` above the limit
  (9.2) waits and goes out later. Without this waiting, at least one pair was missing in 15 of
  30 joint starts of 21 servers with `verify`, with it in none of 20.
- In all three languages: if the DHT first names the record from before a move and then the new
  one, `nodeConnect` dials both addresses and connects, whether nobody answers at the old one
  or someone refuses.
- Not checked: several Kubernetes nodes, other pod networks, NetworkPolicy, IPv6 in the
  cluster, more than 27 pods; that at most 4 checks run at the same time is shown only by
  vectors and tests, not by the cluster.

Verified in code (phase 4d, step 4d.8, 0.142, 2026-12-24; PLANUNG 69):
- Mainline DHT (2.5) in all three languages against `vectors/mainline.json`: examples from BEP
  44, bencode, requests and answers, day keys, entries, lengths and `mainline.cache`; in
  addition fuzzing of the answers. Unit tests only on `127.0.0.1`.
- `interop/docker-nat.ts mainline`: 6 nodes (TypeScript, Go, Rust) in three public networks of
  a container without a network to the outside, plus 12 nodes of an own test server and 12 of
  the library `mainline` 8.0.1; green in two runs in a row. Everyone finds everyone with only
  the peer ID, also via the nodes of the library. One honest one of eight nodes is enough, even
  if the other seven sign wrongly, deliver old entries or foreign keys, stay silent or answer
  unreadably.
- Without `mainline` no UDP packet and no DNS question goes out. If the Mainline DHT is
  blocked, the node keeps running and is back in it about 5 s after it is unblocked.
- With a changed clock: renewed after 60 min, a stopped node is gone after 2 h, and across
  midnight everyone finds everyone.
- Not checked: the public network (see "Still open"), NAT between nodes and the Mainline DHT,
  firewalls under Windows and macOS, a network with thousands of nodes.

Verified in code (step HL.1, 0.150, 2026-12-25; PLANUNG HL), in TypeScript, Go and Rust:
- Checked for too long (8.5, 9.2): a token whose check goes through 8 million combinations
  (`slow` in `vectors/authorizer.json`) gives `429` `busy` in all nine pairs of caller and
  node, never `403`. If the peer additionally has a token that allows the call, it is allowed.
- Duration of such a check without the limit of the steps: 11 s in JS, 40 s in Rust (without
  optimization), 13 ms in Go. With it and the limit per peer, 501 calls in a row together take
  less than 1 s. If a check costs five times as much as here, it is still 0.5 s with the limit
  of the duration (0.151); with the number alone, Rust had not finished after 40 s.
- The token `bomb` (too many facts through one rule) gives `429` in Go, `403` in JS and Rust:
  `biscuit-go` counts the facts only after the whole rule and runs into the time limit before
  that. Both are allowed (8.5).

Verified in code (step KP, 0.152, 2026-12-25; PLANUNG KP), in TypeScript, Go and Rust:
- Stopping a node (6.6): With `closeWaitS` 20, a call of 3 s runs to its end, and meanwhile its handler still dials
  another node. With 1, it is cut off after 1 s with `502`. An open hold does not delay the stopping even with 3600.
- Limits of a container (12.5): `vectors/cgroup.json`, and also on Linux 6.8 with cgroup v2 in a virtual machine:
  half a core and 512 MB, on the group above and on the process's own, seen from outside and with its own cgroup
  namespace. When the limit is used up, each language reports 0 % free CPU while the machine is almost idle.
- In a cluster (Kubernetes 1.33, one machine, service in Go): A revocation handed over with
  `admin.revocations.put` took effect in only one of two instances and was gone after the pods were replaced.
  With `token revoke --node` and a secret, each instance then refused the token. A call of 20 s survived the
  replacement with `closeWaitS` 30; with the default it ended with `502`.
- Not checked: a cluster with several machines, `node.load.*` in a pod (the cluster ran with cgroup v1), Windows.

Verified in code (step PW, 0.153, 2026-12-25; PLANUNG PW), in TypeScript, Go and Rust:
- Port forwarding (12.6) in all nine pairs of languages directly and in six orders over a relay (`interop/forward.ts`,
  246 checks): 1 MB in each direction with the same SHA-256, each side ends first once, two breaks, an unknown name,
  a target that cannot be reached and a missing right. A break reaches the program as a break, not as a normal end.
- A running forwarding ends after a revocation and after the token has expired; with a token for `ssh` and a second
  target, that one gives `403`.
- With the command `alligator` on Windows against an SSH server (OpenSSH, in a container): login with a key through
  a port and over `ProxyCommand`, with the SSH of Windows and that of Git; 3 MB from one session and a file with `scp`.
  After the revocation the session broke off.
- Not checked: sessions of several days, a target behind a DNS name whose address changes, the throughput.

Still open:
- Mainline DHT: it has never run against the public network, only against the own test server
  and the library `mainline` in the container. It is open how many of the nodes there accept
  mutable entries, how long they keep them and whether the default start contacts answer.
- Mainline DHT: an ID bound to the node's own IP (BEP 42). Nodes that demand it possibly do not
  accept `put` from a random ID.
- Connection manager: the order of the classes and hole punching in the real Internet.
- All libraries understand `$goaway` with reason 3, but none sends it yet: above a limit, a
  node still closes the new connection without `$goaway` (9.2).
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
  privacy …`, 13.4; revocations to nodes without a connection between them) are still missing;
  so far one node at a time.
- Local transport on Unix: Go checked only with `GOOS=linux go vet`, Rust only
  written (no Linux target installed); only the named pipe has been run. Run it in CI on
  Linux.
- Rate limit for `$revocations` (8.8, MAY) together with the other rate limits.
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
  aliases with links, invalid ones, `code-hash` and `id` (2, since 0.81); since 0.83 records in
  `invites/` (2 valid, 13 invalid), since 0.148 also an older one with a number in the unused
  field of a redemption (`old_records`).
- Own DHT (2.1, since 0.121): `vectors/dht-blind.json` (created): 7 day keys with signature, 5
  edge cases of `h`, 9 rejected keys, 12 invalid signatures. `vectors/dht.json` (created): 6
  derivations (`k_net`, `k_dht`, `node-id`, `blind-key`, `target`, `k_rec`), 7 entries with
  record, 27 read entries with result (key, day, signature, time, `seq`, record), 21 with wrong
  form, 21 messages with packet in all three sizes, 6 wrongly signed answers, 59 invalid
  messages, 21 invalid packets.
- State machine (`vectors/call-states.json`, created): 35 sequences of events for
  caller and callee in kind 0 to 3 with frames, notification to the application,
  state and credits after each step. The expectations are computed by a separate model
  (`vectors/call-states.py`), not by one of the three implementations.
- Table and store of the DHT (`vectors/dht-table.json`, created, since 0.122): 56 sequences of
  events (candidate, answer, failed attempt, removal, search for the closest contacts, `store`,
  reading, cleanup) with the next contact for `ping`, the result and the state afterwards
  (2.2); seven of them since 0.134 with many close contacts from few networks. The expectations
  are computed by a separate model (`vectors/dht-table.py`).
- Accepting requests of the DHT (`vectors/dht-guard.json`, created, since 0.126): 10 sequences
  with 467 events (request, `store`, the node's own `ping`) with the decision and the number of
  remembered nonces (2.3), also with a changed clock. The expectations are computed by a
  separate model (`vectors/dht-guard.py`).
- Searching and publishing in the DHT (`vectors/dht-search.json`, created, since 0.128): 12
  searches step by step (who is asked, end, result), 20 targets in one bucket, 8 schedules for
  publishing, 6 times with the days of a search, 6 contents of `dht.cache` and 12 broken ones
  (2.4, 11.4); since 0.129 in addition 22 searches on separate paths, since 0.134 in addition
  15 with servers from several networks and 10 waiting times without a start contact. The
  expectations are computed by a separate model (`vectors/dht-search.py`).
- Checks of contacts of the DHT (`vectors/dht-check.json`, created, since 0.129): 15 sequences
  with 1203 events (wanted, its turn, finished, forgotten, pause), who is checked next, who is
  dropped and who pauses, plus 34 times for a new check (2.3). The expectations are computed by
  a separate model (`vectors/dht-check.py`).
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
  (`vectors/token-precheck.json`, 47 cases, 14 of them with a duplicate field); tokens and
  revocation (profile `classic`) from `alligator` with decisions according to 8.5
  (`vectors/tokens.json`).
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
  with a scope, since 0.83 `invite`, since 0.100 `mdns` and `connect`, since 0.112 `peers`,
  since 0.121 `dht`, since 0.125 `relay.guests`, since 0.126 the limits of the DHT, since 0.142
  `mainline`, since 0.144 `appKeyFile` (235 cases for `node.json`, plus 18 contents of the app
  key file).
- Renewal of the `appKey` (`vectors/renewal.json`, created, since 0.154): 59 renewal notes (14 valid, 45 invalid), 154 key rings
  with 1942 steps (accepting, renewing, signing once more, what applies when, who is excluded, content of
  `renewals.key`), among them 48 random ones and the attempts of a thief and of two who help each other, and 3 sets of notes that must give the same result in every order. The
  expectations are computed by a separate model in Python (`vectors/renewal.py`). Notes of roots of profile `pq` with both
  signatures: `vectors/renewal-pq.json` (17, of which 2 valid).
- Transports with several streams (5.5, `vectors/transport-stream.json`, created, since 0.158): 18 keys, 4 sequences of
  messages, the largest message, 11 rejected ones (another stream, the other direction, swapped, repeated, left out,
  changed) and 9 ends of a stream. The expectations are computed by a separate model in Python (`vectors/transport-stream.py`).
- Mainline DHT (`vectors/mainline.json`, created, since 0.142): the examples from BEP 44 with
  target and signature, valid and invalid bencode, the 4 requests and 41 answers (valid,
  rejected, none), 6 day keys with target, 5 generated entries (both profiles, without an
  address, largest `seq`, 16 addresses in the second size) and 19 read ones with the first
  error (also 996 bytes, the longest), 24 lengths before and after filling up, `mainline.cache`
  (2.5). The expectations are computed by a separate model in Python (`vectors/mainline.py`).
- Schemas (`vectors/schema.json`, created): 76 cases (schema as JSON, value as CBOR hex) with
  the first violation (path, reason, message) and the descriptions of the 33 admin methods
  (7.2, 9.3, 11.1). Since 0.146 in addition texts in several languages (7.2): `texts` (choice
  of one text), `answers` (whole answers) and `asks` (arguments of `$describe`).
- Privacy: revocation entry with `until`.
- Audit log (`vectors/audit.json`, created): `log-key`, pseudonyms of two peers, 23
  addresses (15 valid with notation and truncation, 8 invalid), 8 entries as CBOR and a run of
  16 steps (rate 3: discarding, `dropped`, truncating, deleting); since 0.147 five more: with
  other periods (`ipDays` 0; 30 and 365 days), a full day, accesses switched off and on.
- Relay address as multiaddr; items of `node.relay.connect` as a byte stream with inner
  handshake; `node.nat.punch`/`node.nat.sync` sequence.
- Load balancing: selection by rendezvous hashing for fixed keys and provider lists
  (same choice in all three languages); filtering by `must` and value `f` for examples
  made of `load`, `hw` and `needs`.
- State machine (Appendix E): sequences of events with expected states and frames.

## Appendix C: CDDL

To read (informative): CDDL (RFC 8610) describes how the CBOR data is structured. The block
below is what is binding; the table only explains the notations that occur in it.

| Notation | Meaning |
|---|---|
| `name = …` | rule: `name` stands everywhere for what is on the right |
| `a / b` | `a` or `b`; parentheses `(a / b)` group |
| `[a, b]` | array with these elements in this order |
| `[0, id: u53]` | `id:` names an element only for reading; only the value is transmitted |
| `{"desc": a}`, `{"desc" => a}` | map with the text key `"desc"` and a value of kind `a` |
| `{* tstr => a}` | map with arbitrary text keys, each with a value of kind `a` |
| `? a` | `a` may be missing |
| `* a`, `+ a` | `a` any number of times (also none), at least once |
| `0*8 a`, `1*4 a` | `a` at most 8 times, one to four times |
| `"pq"`, `0`, `false` | exactly this text, this number, this value |
| `uint`, `int`, `float` | integer without a sign, integer, floating-point number |
| `0..100` | integer from 0 to 100 |
| `tstr`, `bstr` | text (UTF-8), bytes |
| `bstr .size 16` | exactly 16 bytes; `tstr .size (0..64)`: text with at most 64 bytes |
| `bool`, `null`, `any` | `true` or `false`, no value, any value |
| `; …` | comment up to the end of the line |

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

features = uint                           ; bits 0–1: metadata level 0–2 (3 invalid); bit 2, only
                                          ; in HELLO_I: only asks a question (5.2); bit 3:
                                          ; relay with guests (12.3); bits 4–5: node.key.sync
                                          ; (2.6); bit 6: dials over QUIC, too (3.2); otherwise 0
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

; own DHT (2.1), since 0.121; packets: nonce ‖ AEAD(uint16be(n) ‖ message ‖ zero bytes)
dht-message  = dht-request / dht-answer
dht-request  = [0, dht-txid, t: u53, [], ? dht-sender]                    ; ping
             / [1..2, dht-txid, t: u53, [target: hash32], ? dht-sender]   ; find_node, find_value
             / [3, dht-txid, t: u53, [dht-entry], ? dht-sender]           ; store
dht-answer   = [128, dht-txid, [[ip-bytes, port], port / null], peer-id, ed25519-sig]
             / [129, dht-txid, [[0*8 dht-contact]], peer-id, ed25519-sig]
             / [130, dht-txid, [1, dht-entry] / [0, [0*8 dht-contact]], peer-id, ed25519-sig]
             / [131, dht-txid, [result: 0..7], peer-id, ed25519-sig]
dht-entry    = [blind-key: bstr .size 32, seq: u53, exp: u53, ct: bstr .size 798, ed25519-sig]
dht-contact  = [peer-id, ip-bytes, port]                ; UDP port
dht-sender   = [peer-id, port / null]                   ; TCP port; only a server names itself
dht-txid     = bstr .size 8
dht-cache    = [0*64 [peer-id, ip-bytes, port, seen: u53]]   ; file dht.cache (2.4, 11.4); seen: last
                                                        ; answer, Unix time in ms; since 0.128
mainline-cache = [0*64 [mainline-id, ip-bytes, port, seen: u53]]   ; file mainline.cache (2.5, 11.4), IPv4 only;
                                                        ; seen as in dht-cache; since 0.142
mainline-id  = bstr .size 20                            ; ID of a node of the Mainline DHT
dht-info     = [port, server: bool]                     ; result of node.dht.info (90), UDP port, since 0.128
hash32       = bstr .size 32
ip-bytes     = bstr .size 4 / bstr .size 16             ; IPv4 always 4 bytes
port         = 1..65535
ed25519-sig  = bstr .size 64
update-payload         = [root: root-id, version: tstr, date: uint, notes: tstr,
                          files: {+ tstr => [url: tstr, sha256: bstr .size 32, size: uint]}]
                          ; signed like a revocation, external_aad "alligator/2 update" (11.5)
revocation-payload     = [root: root-id, seq: uint, revocation-id: bstr .size 64,
                          until: uint]                     ; 0 = forever (8.8)
; deterministically encoded, seq and until ≤ 2^53−1, unprotected header empty (8.8)
; pq: revocation as COSE_Sign with two signatures (Ed25519, ML-DSA-65)

; renewal of the appKey (2.6), since 0.154: signed like a revocation, external_aad "alligator/2 renew", with a token plus the token-bundle; times in ms
renewal-payload = [signer: root-id / peer-id, at: uint, keys: [1*16 renewal-key], marks: [*1000 renewal-mark]]
renewal-key     = [key-id, seq: uint, from: uint]       ; the newest first
renewal-mark    = [who: bstr .size 16, at: uint, how: 0..2]   ; ascending by who; 0 readmitted, 1 excluded, copied, 2 excluded, own word (since 0.156)
key-id          = bstr .size 16
renewal-entry   = [note: bstr, token-result / null, root-pq-key: bstr .size 1952 / null]
renewal-id      = bstr .size 16
key-sync-args   = [[*16 renewal-id]]                    ; node.key.sync (94), since 0.156; result null
renewal-path    = [*16 bstr .size 16]                   ; since 0.156: on whose word it counts, as a hash like who, the last one first; empty: the signer itself counts
key-sync-item   = [*16 renewal-id] / [renewal-entry, [*16 appKey: tstr .size (1..256)], renewal-path]   ; the first item from B is IDs
renewals-file   = [2, start: key-id, [*16 [renewal-entry, renewal-path]], [* [appKey: tstr .size (1..256), since: uint]],
                   [* [bstr .size 16, [*1000 [bstr .size 16, uint, own: bool]]]],
                   last: renewal-key / null]              ; renewals.key (11.4), like this since 0.164; since: since when the node has had the key, ms; after that, on whose word (hash like who) who is excluded in dropped ones and when, all together at most 16,000; last: the active key if no note names it any more (2.6)
renewals-todo   = [2, guest: bool, founder: bool, [*1000 [peer-id, since: uint, state: 0..2]]]   ; renewals.todo (11.4), since 0.163; ms; 0 waiting, 1 lost device, 2 excluded; never guest and founder at the same time
                ; the form of 0.156 is read too: [1, guest: bool, [*1000 …]], founder is false then
admin-key-status = {"role": "leads" / "follows" / "right" / "alone",      ; admin.key.status (11.1), since 0.156; all times in ms
                    "since": uint, "next": uint / null, "old": uint / null,  ; since 0: still the first key
                    "out": [* {"peer": peer-id / null, "time": uint}],       ; the most recent first
                    "waiting": [* {"peer": peer-id, "time": uint}],
                    "renews": uint / null,                                   ; from when on the node renews for those waiting
                    ? "future": uint}                                        ; time of the last renewal if it lies in the future (since 0.164)
admin-key-renew = {? "fast": bool, ? "later": bool, ? "out": [*1000 peer-id], ? "back": [*1000 peer-id]}

ticket-payload = [peer-id, [0*16 multiaddr], ? static-ek: kem-ek]   ; text: "alg1" ‖ base32(cbor), deterministic, without static-ek ≤ 1 KB (2)
invite-payload = [[peer-id, [0*16 multiaddr]], code: bstr .size 16, expires: uint, flags: uint, ? net: tstr .size (1..256)]
                 ; text: "ali1" ‖ base32(cbor), deterministic, ≤ 1 KB, generated ≤ 300 characters; expires, flags ≤ 2^53−1 (2)

token-result = [token: bstr, ? seal: bstr .size 3309, ? root-pq-key: bstr .size 1952]   ; $token
invite-args   = [code: bstr .size 16, ? back: [root-id, token-result]]   ; $invite (7.1), since 0.84; back since 0.85
invite-result = [root-id, token-result, ? devices: [+ peer-id]]   ; $invite; devices since 0.94
invite-renew-args   = [? token-ref]                           ; node.invite.renew (2), since 0.86
invite-renew-result = [root-id, token-result, ? devices: [+ peer-id]]   ; devices since 0.94
device-args   = [peer-id]          ; node.devices.revoke (75) → uint, .lost (76) and node.invite.gone (77) → null, since 0.94

; audit log (9.3, 13.3); files in audit/ as a CBOR sequence (11.4)
audit-entry = [time-ms: uint, kind: "forbidden" / "busy" / "token" / "conn" / "rejected" / "invite" / "dropped" / "open" / "call",
               peer: bstr .size 16 / null, ip: tstr / null, detail: tstr]

; admin API, read-only part (11.1)
admin-status = {"version": tstr, "profile": "pq" / "classic", "metadata-level": 0..2,
                "peer-id": bstr, "uptime-s": uint, "connections": uint,
                ? "reach": "public" / "private" / "unknown",   ; 12.2, since 0.72
                ? "addresses": [* tstr],       ; addresses of the node's own record in text form
                ? "relays": [* {"address": tstr, "reserved": bool}],  ; 12.3, only with "use", since 0.74
                ? "groups": [* tstr],          ; groups of the node's own tokens (11.1), since 0.95
                ? "keep": [* {"peer": tstr, "state": peer-state, ? "retryInS": uint}],  ; 12.1, only with connect.keep, since 0.102
                                               ; retryInS only in state "backoff"
                ? "dht": {"mode": "server" / "client", "state": "starting" / "ready" / "alone",
                          "contacts": uint, "verified": uint / null, "stored": uint,
                          "published": uint, "inbound": uint,    ; 2.4, only with dht, since 0.128;
                                               ; verified: verified contacts (2.3), null without "verify"
                          ? "weak-key": bool},                   ; as in mainline-status, since 0.144
                ? "mainline": mainline-status}                   ; 2.5, only with mainline, since 0.142
mainline-status = {"state": "starting" / "ready" / "alone", "contacts": uint,
                "published": uint, "weak-key": bool,   ; weak-key: appKey has fewer than 20 characters
                "too-large": bool}     ; the node's own addresses do not fit into any entry
peer-state   = "idle" / "connecting" / "direct" / "relayed" / "punching" / "backoff" / "closing"   ; 12.1
peer-info    = {"peer-id": bstr, "address": tstr, "since": uint, "direction": "in" / "out",
                "open-calls": uint, ? "end": uint,     ; times in ms; "end" only with live
                "via": "direct" / "relay", "keep": bool,  ; 12.1, here since 0.102; keep: permanent peer
                "transport": "tcp" / "ws" / "quic" / "local" / "relay"}   ; since 0.167

; admin API, writing part (11.1)
group       = [name: tstr, methods: [* tstr], prefixes: [* tstr]]
root-scope  = {"prefixes": [* tstr], "groups": [* tstr]}  ; 8.12, since 0.96 (0.82–0.95: {"id", "groups"})
root-info   = {"id": root-id, ? "scope": root-scope}    ; admin.roots.info
node-config = {"profile": "pq" / "classic", "mode": "closed" / "open", "listen": [* tstr],
                                                          ; without v, seed, appKey, appKeyFile
               "announce": [0*16 tstr] / null, "local": tstr / false / null,
               "roots": [* (tstr / {"id": tstr, "scope": root-scope})],  ; object since 0.96
               "access": tstr / null, "limits": {* tstr => uint},
               "metadata": 0..2, "adminRemote": bool,
               ? "trustGroupsFrom": [* tstr] / null,      ; since 0.95
               "mdns": {"answer": bool, "ask": bool},     ; since 0.100
               "connect": {"pkarr": bool, "lookup": bool, "punch": bool, "quic": bool,
                           "keep": [0*16 tstr]} / false,
                                                          ; since 0.100, keep and false since 0.102, quic since 0.167
               "peers": {0*64 tstr => tstr},              ; name => peer ID or ticket, since 0.112
               "pkarr": [0*8 tstr], "load": bool, "hw": hw / null,
               "dht": {"on": bool, "mode": "auto" / "server" / "client", "port": port / null,
                       "bootstrap": [0*16 tstr], "scope": "public" / "lan", "verify": bool,
                       "paths": 1..4, "perSubnet": 0..20},   ; since 0.121
               "mainline": {"on": bool, "bootstrap": [0*8 tstr], "port": port / null},   ; 2.5, since 0.142
               "log": {"keepDays": 1..730, "ipDays": 0..730, "access": bool},   ; 9.3, 13.3, since 0.147
               "forward": {0*32 tstr => tstr},             ; 12.6, since 0.153
               "nat": {"observe": bool, "dialback": bool, "punch": bool},
               "portMapping": bool, "relay": {"serve": bool, "guests": bool, "use": [0*4 tstr]},
                                                          ; these three here since 0.111, guests since 0.125
               "ws": {"origins": [* tstr], "trustedProxies": [* tstr],
                      "tls": {"cert": tstr, "key": tstr} / null},
               "proxy": tstr / false / null,
               "invite": {"groups": [1*16 tstr], "confirm": bool} / null}     ; values as in 11.4
; invitations at the inviter (2, 11.1, 11.4), since 0.83
invite-record = [code-hash: bstr .size 32, groups: [1*4 tstr], uses: uint, expires: uint,
                 valid-s: uint, flags: uint, anywhere: bool, created: uint,
                 label: tstr / null, net: tstr / null, [* invite-redemption], ? via: [1*16 peer-id]]
                ; file invites/<id>, deterministic; times in Unix seconds
                ; via (since 0.162): renewed on the word of these own devices (2)
invite-redemption = [peer: peer-id, time: uint, unused: uint, until: uint,
                     [* [token-bytes: bstr, ? seal: bstr]]]   ; filled from redemption on
                    ; unused: 0; when reading, any number is valid (records before 0.148)
invite-create = {"groups": [1*4 tstr], ? "uses": 1..100, ? "expiresS": 60..2592000,
                 ? "validS": 3600..7776000, ? "confirm": bool, ? "mutual": bool,
                 ? "device": bool, ? "net": bool, ? "anywhere": bool,
                 ? "label": tstr .size (0..64)}
invite-info = {"id": tstr, "groups": [* tstr], "uses": uint, "expires": uint,
               "valid-s": uint, "flags": uint, "anywhere": bool, "label": tstr / null,
               "created": uint, "redeemed": [* {"peer": peer-id, "time": uint,
               "until": uint}]}
invites-accept-result = {"peer": peer-id, "root": root-id, "ref": bstr .size 16,   ; since 0.84
                         "back": bool, "device": bool}                               ; since 0.85, device since 0.94
; own devices (2, 11.4), since 0.94: file invites/devices, deterministic
invite-devices = [[* [peer-id, root-id, lost: bool, [* [op: 0..1, peer-id]]]],   ; op 0 revocation, 1 lost
                  [* [contact: peer-id, lost: peer-id]]]                          ; still to be delivered
invite-device-info = {"peer": peer-id, "root": root-id, "lost": bool, "waiting": uint}
invites-lost-result = {"revoked": uint, "waiting": uint, "renewed": bool}   ; renewed since 0.156
invite-pending = {"id": tstr, "peer": peer-id, "label": tstr / null, "groups": [* tstr],
                  "since": uint, ? "end": uint}   ; since 0.85; ms; "end" only with live

; access and erasure (13.4)
privacy-export = {"peer-id": bstr, "tokens": [* token-bundle], "log": [* audit-entry],
                  "log-total": uint,     ; since 0.147; "log" names the most recent of them that fit (13.4)
                  "connections": [* peer-info], "keys": [* bstr],
                  "invites": [* {"id": tstr, "label": tstr / null, "time": uint,
                                 "until": uint}],     ; "invites" since 0.84
                  ; "devices" to "revocations" since 0.130
                  "devices": [? {"root": root-id, "lost": bool}],   ; the peer is an own device
                  "reports": [* {"to": peer-id, "about": peer-id,
                                 "kind": "revoke" / "lost" / "gone"}],
                  "from": [* {"ref": token-ref, "peer": peer-id, "time": uint,   ; Unix time in s
                              "devices": [* peer-id], "lost": [* peer-id],
                              "key": bool,                                 ; since 0.156: it follows this one for the appKey (2.6)
                              ? "inviter": peer-id, ? "back": tstr}],      ; since 0.162 (11.4)
                  "config": [* {"path": tstr, "value": tstr}],
                  "records": [? {"addresses": [* tstr], "time": uint, "until": uint}],   ; ms
                  "attempts": [? {"dial": uint, "punch": uint, "addresses": [* tstr],
                                  ? "tcp-until": uint}],                   ; since 0.167; ms
                  "renewals": [? {"out": bool / null, "time": uint / null,   ; since 0.155 (2.6); ms
                                  "waiting": uint / null,                  ; since 0.156
                                  "signed": [* uint], "passed": [* uint]}],
                  "revocations": uint,
                  ? "dht": [? {"address": tstr, "seen": uint}],     ; only with dht, since 0.128
                  ? "dht-verify": [? {"until": uint / null, "failed": [* tstr]}]}   ; only with dht, since 0.130; ms
token-bundle   = [token-bytes: bstr, ? seal: bstr, ? root-pq-key: bstr]   ; like $token
privacy-delete = {"deleted": {"tokens": uint, "keys": uint, "invites": uint,   ; "invites" since 0.84
                              "records": 0..1, "attempts": 0..1,    ; since 0.130
                              ? "dht": 0..1},                       ; only with dht, since 0.128
                  "retained": {"log": uint, "log-until": uint / null, "revocations": uint,
                               "connections": uint,
                               "devices": 0..1, "reports": uint,    ; since 0.130, only counted
                               "from": uint, "config": uint,
                               "renewals": 0..1}}                    ; since 0.155

; protocol methods (section 7.1)
goaway-args    = [? reason: uint, ? calls: uint]
                                           ; $goaway (6.6), NOTIFY to 2^20; 0 end, 1 idle, 2 duplicate,
                                           ; 3 limit, 4 direct; missing or unknown as 0; since 0.111
                                           ; calls: CALLs sent without $ping, only over QUIC (5.6), since 0.160
describe-args   = [? language: tstr .size (0..35)]   ; since 0.146; empty = default text (7.2)
describe-result = {* tstr => description}            ; here every text is a tstr, never a map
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
               ? "groups" => [+ tstr] / [+ [+ tstr]]}       ; 12.5, since 0.95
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

; connections (section 12)
hold-args      = []                                 ; node.conn.hold (12.1), no items, result null
relay-request  = [conn-id: uint, from: peer-id]      ; item of node.relay.reserve
punch-args     = [[* multiaddr]]                    ; node.nat.punch, result has the same structure
load           = {"cpu" => 0..100, "ram" => uint, "net" => uint, "open" => uint, "max" => uint,
                  ? "gpu" => 0..100, ? "vram" => uint, ? "hw" => hw}
hw             = {? "cpu" => {"cores" => uint, "score" => uint}, ? "ram" => uint,
                  ? "gpu" => [* {"vram" => uint, "score" => uint, "api" => [* tstr]}],
                  ? "net" => {"up" => uint, "down" => uint}}
; relay address: <multiaddr of the relay>/alg-relay/<peer-id of the relay>, code 0x300003

present-args    = [[* token-ref]]
```

## Appendix D: Changes

Until the first version 2.0.0 the specification keeps no list of the individual drafts. What
has changed from one draft to the next is in the Git history of this file
(`git log -- spec/SPEC.md`): every draft has a commit there that names it and says whether
nodes of the old and the new draft still understand each other. The earlier list up to draft
0.136 is preserved there as well. The reasons are in `PLANUNG.md`.

From version 2.0.0 on, a short list per version is here: first whether nodes of the old and the
new version understand each other, then what is new, changed, removed or fixed, with a
reference to the section. The versions 1.x belong to the predecessor, which is no longer
supported (section 10).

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
| any | connection ends, over QUIC also only the stream of the call (5.6) | 502 locally (not after own cancellation) | CLOSED |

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
| any | connection ends, over QUIC also only the stream of the call (5.6) | cancel handler | CLOSED |
