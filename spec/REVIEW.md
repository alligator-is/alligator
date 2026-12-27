# Reviewing Alligator v2

For people who know cryptography, protocols or authorization and want to look for mistakes. An
answer to a single question below already helps.

Alligator is a peer-to-peer RPC protocol: nodes offer methods, tokens decide who may call what.
It exists three times, in TypeScript, Go and Rust, without shared native code. State of this page:
draft 0.156, December 2026.

The specification is [SPEC.md](SPEC.md) (German, it applies). The English translation
[SPEC.en.md](SPEC.en.md) is from the same draft.

## What it protects, and against whom

| Attacker | Protection | SPEC |
|---|---|---|
| Listens, also to decrypt later | Noise IK, forward secrecy; in profile `pq` (default) also ML-KEM-768 | 4, 4.1 |
| Has a quantum computer, active or later | hybrid: X25519 **and** ML-KEM-768 must be broken, for confidentiality and for both identities; roots sign with Ed25519 **and** ML-DSA-65 | 4.1, 8.11 |
| Changes, repeats or drops packets | authenticated keys, AEAD; the responder does not act before the first valid transport message | 4 |
| Knows the address but not the `appKey` | the first message fails, always the same way and without an answer | 4 |
| Left the network, or has a device that was lost, and still knows the `appKey` | the network gets a new one; it goes only to peers that have a right at that moment, or that the node's own settings name | 2.6 |
| Takes part without rights | closed mode, limits on everything a stranger can cause | 8.10, 9.2 |
| Stole a token | a token is bound to the peer ID of its holder | 8.5 |
| Wants to block a node with an expensive token | time and steps of a check are limited, also within one rule, and so is their number per peer | 8.5, 9.2 |
| Has rights and wants more | tokens can only be narrowed; the scope of a root is checked in code | 8.6, 8.12 |

**What it does not protect:**

- Who talks to whom, when and how much: IP addresses and times stay visible. Padding only hides the exact sizes.
- The first handshake message has no forward secrecy and only classical encryption. Whoever breaks
  X25519 later, or gets the responder's key, learns the initiator's peer ID from a recording.
- Restrictions that a holder adds to a token are signed with Ed25519 only.
- An invitation is only as well protected as the way it takes to the other person. Whoever reads it on
  the way can redeem it first. Whoever swaps it for one of their own invites instead, and neither side
  notices; if it was for an own device, their node then counts as one. `confirm` shows the inviting
  side who redeems, but does not reveal a swapped invitation.
- A stolen node key works until its tokens are revoked or expire, and a node can hold back
  revocations.
- Whoever has the `appKey` can pass it on. Someone excluded finds the nodes until the new key applies
  (7 days, after a loss 1 hour) and sees at known addresses that something answers. Until its loss is
  reported, a stolen own device can do what its owner could, also exclude the owner's other devices.
- Timing in TypeScript: JavaScript gives no constant time.
- Secrets are not wiped from memory everywhere, although SPEC 9.3 asks for it.
- Flooding with traffic, and mistakes in the application behind a method.

## Where to look first

| Part | SPEC | TypeScript `js/src/` | Go `go/` | Rust `rust/src/` |
|---|---|---|---|---|
| 1. Noise IK | 4 | `noise.ts` (**own code**), `hello.ts`, `secure.ts`, `transport.ts` | `noise.go`, `hello.go`, `transport.go` | `noise.rs` (own X25519 step), `hello.rs`, `transport.rs` |
| 2. ML-KEM part, new keys | 4.1 | `pq.ts` | `pq.go` | `pq.rs` |
| 3. Keys and peer IDs | 1 | `identity.ts` | `identity.go` | `identity.rs` |
| 4. Tokens: check before the library, decision | 8.2–8.7, 8.12 | `biscuit.ts`, `authorizer.ts` | `biscuit.go`, `authorizer.go` | `biscuit.rs`, `authorizer.rs` |
| 5. Root signatures: seal and revocation | 8.8, 8.11 | `roots.ts`, `revocations.ts` | `invites.go`, `authorizer.go`, `revocations.go` | `roots.rs`, `issue.rs`, `revocations.rs` |
| 6. Invitations | 2 | `invite.ts`, `invite-redeem.ts`, `invite-accept.ts` | `invite.go`, `invite_redeem.go`, `invite_accept.go` | `invite.rs`, `invite_redeem.rs`, `invite_accept.rs` |
| 7. New `appKey`: notes, who gets it, several keys in one handshake | 2.6, 4 | `renewals.ts`, `key-trust.ts`, `key-share.ts`, `key-renew.ts`, `noise.ts` | `renewals.go`, `renewals_ring.go`, `renewals_marks.go`, `key_trust.go`, `key_share.go`, `key_renew.go`, `noise.go` | `renewals.rs`, `renewals_ring.rs`, `renewals_make.rs`, `key_trust.rs`, `key_share.rs`, `key_renew.rs`, `noise.rs` |

After that: the daily blinded Ed25519 keys of the DHT (SPEC 2.1; `dht-blind.ts`, `dht_blind.go`,
`dht_blind.rs`), which are own code too, and the encrypted key file of a root (SPEC 11.3).

## Own code and libraries

Own code in all three languages: the ML-KEM exchange around Noise and the new keys, the CBOR
codec, the token check before the Biscuit library, the authorizer, invitations, DHT. In TypeScript
also Noise itself. Algorithms such as X25519, ChaCha20, ML-KEM and ML-DSA always come from a
library. What the libraries say about audits (README of the version used; for Go the
[Go blog](https://go.dev/blog/tob-crypto-audit)):

| | TypeScript | Go | Rust |
|---|---|---|---|
| Noise | own code | `flynn/noise` 1.1.0: says nothing | `snow` 0.10.3: no formal audit |
| X25519, Ed25519 | `@noble/curves` 2.5.1: audited, last at 2.3.0 | standard library: audited 2025; `x/crypto`, `filippo.io/edwards25519` 1.2.0: say nothing | `curve25519-dalek` 5.1.0, `ed25519-dalek` 3.0.0: say nothing |
| ChaCha20-Poly1305, BLAKE2s | `@noble/ciphers` 2.5.0, `@noble/hashes` 2.5.1: audited, both at 1.0.0 | `x/crypto` 0.62.0: says nothing | `chacha20poly1305` 0.11.0: one audit; `blake2` 0.11.0: says nothing |
| ML-KEM-768 | `@noble/post-quantum` 0.8.0: not independently audited | `crypto/mlkem`: in the 2025 audit | `ml-kem` 0.3.8: never audited |
| ML-DSA-65 | `@noble/post-quantum` 0.8.0: as above | `crypto/mldsa`: not named in that audit | `ml-dsa` 0.1.3: never audited |
| Biscuit | `biscuit-wasm` 0.7.0 | `biscuit-go` 2.2.3 | `biscuit-auth` 7.0.0 |

The READMEs of the three Biscuit libraries say nothing about audits; the
[Biscuit project](https://github.com/eclipse-biscuit/biscuit) itself says it is looking for one.

## How it is tested

- **Vectors** (`spec/vectors/`): the same files in all three languages, with many invalid inputs.
  Most are generated by our own code; the Noise vector `cacophony-ik.json` comes from another
  implementation. We do not run NIST's vectors for ML-KEM and ML-DSA ourselves; three different
  libraries have to give the same bytes.
- **Interop** (`node interop/run.ts`): each language as client against each as server, both
  profiles, with wrong keys, wrong `appKey`, wrong profile, and rights.
- **Noise compared** (`node interop/noise.ts`): random handshakes, with fixed one-time keys, through
  our own TypeScript code, `flynn/noise` and `snow`. Every byte has to be the same, and all three have to
  refuse changed messages and those with a DH of zeros.
- **Fuzzing**, longer every night: CBOR, frames, HELLO, manifest, addresses, peer IDs, DHT
  messages and the state machine of a call; in Go also the token check, compared with the protobuf
  library. **Not fuzzed yet:** revocations, invitations, tickets and address records.
- **Dependencies** are checked for known vulnerabilities on every push and every night.
- There is no formal model of the handshake.

## Questions we would like answered

1. **New keys** (4.1): `(k1', k2') = HKDF(h, "alligator/2 pq" ‖ k1 ‖ k2 ‖ ss-e ‖ ss-r ‖ ss-i)`, with
   the public handshake hash `h` as salt. Do the keys stay secret if only X25519 or only ML-KEM holds?
2. **Binding**: the ML-KEM keys and ciphertexts enter `h` only as encrypted payload, and the
   responder's full peer ID is never hashed on its own. Is there an identity misbinding, above all
   once X25519 is broken?
3. **Fetching keys**: if a side does not know the other's ML-KEM key, a first connection only fetches
   it. Can an attacker use this step to weaken the next connection or to learn something?
4. **One seed**: Ed25519, X25519, ML-KEM and ML-DSA keys of a node come from one 32-byte seed, and
   its Ed25519 key signs address records, tokens and revocations. Is the separation sufficient?
5. **Seal** (8.11): ML-DSA-65 signs `root-id ‖ Ed25519 signature of the first block`, not the block
   itself. Does the argument in the SPEC hold against someone who has the Ed25519 key?
6. **Token check** (8.2): our own code checks size, version and blocks of a token before the Biscuit
   library does, and reads its holder and groups. Can the two ever read the same bytes differently?
7. **Decision** (8.5, 8.12): can a holder, or a root with a scope, get more than intended, also
   through the 60-second cache?
8. **Invitations** (2): whoever sends the one-time code first gets the rights of the invitation. The
   inviting node keeps only a hash of it. Can someone without the code redeem an invitation, or use
   one more often than allowed, also with several attempts at once?
9. **Noise in TypeScript**: is `noise.ts` correct, and is its timing acceptable for a server?
10. **Noise in Rust**: `snow` gets an own X25519 step that rejects all-zero results, and hands out the
    raw split keys. Is that used safely?
11. **New `appKey`** (2.6): any order of the same notes has to give the same keys and exclusions. Can
    someone with an old key, an expired or revoked token, or a lost device get the new key, make
    nodes disagree for good, or exclude somebody they should not?
12. **Several keys** (2.6): for up to 90 days a responder tries the first message with each key it
    still accepts. Does the time it takes, or anything else, tell a stranger which key was used?

Please report a finding in private, as [SECURITY.md](../SECURITY.md) says. Questions about the
design, without a finding, are welcome as an issue.
