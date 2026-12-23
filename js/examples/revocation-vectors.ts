/**
 * Generates vectors/revocation.json (SPEC 8.8, PLANUNG 3.5): valid and invalid
 * revocation entries in both profiles and a sequence for the store per root
 * (results of addRevocation, replies to $revocations, deletion after `until`).
 *
 *   node examples/revocation-vectors.ts ../spec/vectors/revocation.json
 */
import { writeFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { bytesToNumberLE, numberToBytesLE } from "@noble/curves/utils.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { concatBytes, fromHex, toHex } from "../src/bytes.ts";
import { encodeValue, type Value } from "../src/cbor.ts";
import { createRoot, signRevocation, verifyRevocation, type Root } from "../src/roots.ts";
import { addRevocation, createRevocationStore, pruneRevocations, revocationsGapless, revocationsSince } from "../src/revocations.ts";

const out = process.argv[2] ?? "../spec/vectors/revocation.json";
const enc = (s: string) => new TextEncoder().encode(s);
const AAD = enc("alligator/2 revoke");
const classic = createRoot(new Uint8Array(32).fill(7), "classic");
const pq = createRoot(new Uint8Array(32).fill(7), "pq");
const other = createRoot(new Uint8Array(32).fill(8), "classic");
const otherPq = createRoot(new Uint8Array(32).fill(8), "pq");
const rid = (b: number) => new Uint8Array(64).fill(b);
const BIS = 1803859200; // 2027-03-01
const hdr = (alg: number) => encodeValue(new Map<number, Value>([[1, alg]]));
const payloadOf = (root: Root, seq: Value, id: Uint8Array, until: Value) => encodeValue([root.rootId, seq, id, until]);

/** COSE_Sign1 with freely chosen parts (for invalid cases). */
function sign1(o: { root: Root; payload: Uint8Array; prot?: Uint8Array; unprot?: Map<number, Value>; aad?: Uint8Array; key?: Uint8Array }): Uint8Array {
	const prot = o.prot ?? hdr(-8);
	const sig = ed25519.sign(encodeValue(["Signature1", prot, o.aad ?? AAD, o.payload]), o.key ?? o.root.seed);
	return encodeValue([prot, o.unprot ?? new Map(), o.payload, sig]);
}

/** COSE_Sign with two signatures (for invalid cases). */
function signPq(o: { root: Root; payload: Uint8Array; body?: Uint8Array; order?: "ed-pq" | "pq-ed" | "ed"; pqKey?: Uint8Array }): Uint8Array {
	const body = o.body ?? new Uint8Array();
	const tbs = (p: Uint8Array) => encodeValue(["Signature", body, p, AAD, o.payload]);
	const sEd: Value = [hdr(-8), new Map(), ed25519.sign(tbs(hdr(-8)), o.root.seed)];
	const sPq: Value = [hdr(-49), new Map(), ml_dsa65.sign(tbs(hdr(-49)), o.pqKey ?? o.root.mldsa!.secretKey, { extraEntropy: false })];
	const sigs = o.order === "pq-ed" ? [sPq, sEd] : o.order === "ed" ? [sEd] : [sEd, sPq];
	return encodeValue([body, new Map(), o.payload, sigs]);
}

type Case = { name: string; root: "classic" | "pq"; entry: Uint8Array; rootPqKey?: Uint8Array | null; valid: boolean };
const cases: Case[] = [];
const add = (name: string, root: "classic" | "pq", entry: Uint8Array, valid: boolean, rootPqKey?: Uint8Array | null) => cases.push({ name, root, entry, valid, rootPqKey });

// valid
add("classic valid", "classic", signRevocation(classic, 1, rid(0xa1), BIS, { deterministic: true }), true);
add("classic without expiry (until 0)", "classic", signRevocation(classic, 2, rid(0xa2), 0, { deterministic: true }), true);
add("pq valid", "pq", signRevocation(pq, 1, rid(0xb1), BIS, { deterministic: true }), true);
// invalid, classic
const p1 = payloadOf(classic, 3, rid(0xa3), BIS);
add("classic without external_aad", "classic", sign1({ root: classic, payload: p1, aad: new Uint8Array() }), false);
add("classic aad of an address record", "classic", sign1({ root: classic, payload: p1, aad: enc("alligator/2 addr") }), false);
add("classic entry of another root", "classic", signRevocation(other, 3, rid(0xa3), BIS, { deterministic: true }), false);
add("classic root ID in the payload wrong", "classic", sign1({ root: classic, payload: payloadOf(other, 3, rid(0xa3), BIS) }), false);
{
	const good = signRevocation(classic, 3, rid(0xa3), BIS, { deterministic: true });
	const bad = good.slice();
	bad[bad.length - 70] = bad[bad.length - 70]! ^ 1; // one byte in the payload (until)
	add("classic payload modified afterwards", "classic", bad, false);
}
add("classic unprotected header not empty", "classic", sign1({ root: classic, payload: p1, unprot: new Map<number, Value>([[4, Uint8Array.of(1)]]) }), false);
add("classic algorithm ES256 in the header", "classic", sign1({ root: classic, payload: p1, prot: hdr(-7) }), false);
{
	// seq as half float 1.0 (f9 3c00) instead of uint
	const raw = encodeValue([classic.rootId, 4242, rid(0xa4), BIS]);
	const i = raw.indexOf(0x19); // 4242 = 19 10 92
	const p = new Uint8Array([...raw.subarray(0, i), 0xf9, 0x3c, 0x00, ...raw.subarray(i + 3)]);
	add("classic seq as float", "classic", sign1({ root: classic, payload: p }), false);
}
add("classic seq as float -0.0", "classic", sign1({ root: classic, payload: payloadOf(classic, -0, rid(0xa5), BIS) }), false);
add("classic until as float -0.0", "classic", sign1({ root: classic, payload: payloadOf(classic, 5, rid(0xa5), -0) }), false);
add("classic seq negative", "classic", sign1({ root: classic, payload: payloadOf(classic, -1, rid(0xa5), BIS) }), false);
add("classic revocation ID with 63 bytes", "classic", sign1({ root: classic, payload: payloadOf(classic, 5, new Uint8Array(63), BIS) }), false);
add("classic payload with 5 elements", "classic", sign1({ root: classic, payload: encodeValue([classic.rootId, 5, rid(0xa5), BIS, 0]) }), false);
add("classic until as text", "classic", sign1({ root: classic, payload: payloadOf(classic, 5, rid(0xa5), "2027") }), false);
add("classic signature with wrong key", "classic", sign1({ root: classic, payload: p1, key: other.seed }), false);
{
	// not canonical: length of the signature encoded with 2 instead of 1 byte (59 0040 instead of 58 40)
	const good = signRevocation(classic, 6, rid(0xa6), BIS, { deterministic: true });
	const i = good.length - 66;
	const bad = new Uint8Array([...good.subarray(0, i), 0x59, 0x00, 0x40, ...good.subarray(i + 2)]);
	add("classic non-canonical CBOR", "classic", bad, false);
}
{
	// R with torsion component (T of order 8): only valid with cofactor (SPEC 1)
	const P = ed25519.Point;
	const L = P.Fn.ORDER;
	const { scalar: a, pointBytes: A } = ed25519.utils.getExtendedPublicKey(classic.seed);
	const r = bytesToNumberLE(sha512(enc("torsion"))) % L;
	const R = P.BASE.multiply(r).add(P.fromBytes(fromHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a"))).toBytes();
	const prot = hdr(-8);
	const msg = encodeValue(["Signature1", prot, AAD, p1]);
	const k = bytesToNumberLE(sha512(concatBytes(R, A, msg))) % L;
	const sig = concatBytes(R, numberToBytesLE((r + k * a) % L, 32));
	if (!ed25519.verify(sig, msg, A, { zip215: false })) throw new Error("not valid with cofactor");
	add("classic R with torsion component (only valid with cofactor)", "classic", encodeValue([prot, new Map(), p1, sig]), false);
}
add("classic as COSE_Sign", "classic", signPq({ root: { ...classic, mldsa: pq.mldsa }, payload: p1 }), false);
// invalid, pq
const pp = payloadOf(pq, 2, rid(0xb2), BIS);
add("pq only Ed25519 signature", "pq", signPq({ root: pq, payload: pp, order: "ed" }), false);
add("pq signatures swapped", "pq", signPq({ root: pq, payload: pp, order: "pq-ed" }), false);
add("pq ML-DSA with foreign key", "pq", signPq({ root: pq, payload: pp, pqKey: otherPq.mldsa!.secretKey }), false);
add("pq protected header of the COSE_Sign not empty", "pq", signPq({ root: pq, payload: pp, body: hdr(-8) }), false);
add("pq wrong rootPqKey", "pq", signRevocation(pq, 2, rid(0xb2), BIS, { deterministic: true }), false, otherPq.mldsa!.publicKey);
add("pq without rootPqKey", "pq", signRevocation(pq, 2, rid(0xb2), BIS, { deterministic: true }), false, null);
add("pq as COSE_Sign1", "pq", sign1({ root: pq, payload: pp }), false);

// Expectations from our own check (and against the target above)
const roots = { classic, pq };
const outCases = cases.map((c) => {
	const root = roots[c.root];
	const key = c.rootPqKey === null ? undefined : (c.rootPqKey ?? root.mldsa?.publicKey);
	let got: { seq: number; revocationId: string; until: number } | undefined;
	try {
		const r = verifyRevocation(c.entry, root.rootId, key);
		got = { seq: r.seq, revocationId: toHex(r.revocationId), until: r.until };
	} catch {
		got = undefined;
	}
	if (!!got !== c.valid) throw new Error(`case "${c.name}": expected ${c.valid ? "valid" : "invalid"}`);
	return { name: c.name, root: c.root, entry: toHex(c.entry), rootPqKey: key ? toHex(key) : null, valid: c.valid, ...(got ?? {}) };
});

// Sequence for the store (profile classic): results and replies to $revocations.
const NOW = new Date("2027-01-01T00:00:00Z");
const LATER = new Date("2027-06-01T00:00:00Z");
const e = {
	s1: signRevocation(classic, 1, rid(0xc1), BIS, { deterministic: true }),
	s2: signRevocation(classic, 2, rid(0xc2), 0, { deterministic: true }),
	s5: signRevocation(classic, 5, rid(0xc5), BIS, { deterministic: true }),
	s3: signRevocation(classic, 3, rid(0xc3), 1767225600, { deterministic: true }), // 2026-01-01: already expired
	s4: signRevocation(classic, 4, rid(0xc4), BIS, { deterministic: true }),
	s2b: signRevocation(classic, 2, rid(0xc9), 0, { deterministic: true }), // same seq, other ID
	foreign: signRevocation(other, 1, rid(0xd1), BIS, { deterministic: true }),
	bad: sign1({ root: classic, payload: payloadOf(classic, 6, rid(0xc6), BIS), aad: new Uint8Array() }),
};
const store = createRevocationStore([{ rootId: classic.rootId }]);
type Step = { gapless: number } | { add?: string; now?: string; expect?: string } | { since: number; expect: { seqs: number[]; maxSeq: number | null } } | { sinceRoot: string; since: number; expect: { seqs: number[]; maxSeq: number | null } } | { prune: string; expect: number };
const steps: Step[] = [];
const seqsOf = (entries: Uint8Array[]) => entries.map((x) => verifyRevocation(x, classic.rootId).seq);
for (const name of ["s1", "s2", "s5", "s3", "s2b", "foreign", "bad", "s4", "s1"] as const) {
	steps.push({ add: name, expect: addRevocation(store, e[name], NOW).result });
	// highest gapless seq (8.8): 2 after s5, 3 after the expired s3, 5 after s4
	if (name === "s5" || name === "s3" || (name === "s4")) steps.push({ gapless: revocationsGapless(store, classic.rootId)! });
}
for (const since of [0, 2, 5]) {
	const r = revocationsSince(store, classic.rootId, since);
	steps.push({ since, expect: { seqs: seqsOf(r.entries), maxSeq: r.maxSeq } });
}
{
	const r = revocationsSince(store, other.rootId, 0);
	steps.push({ sinceRoot: toHex(other.rootId), since: 0, expect: { seqs: [], maxSeq: r.maxSeq } });
}
steps.push({ prune: LATER.toISOString(), expect: pruneRevocations(store, LATER) });
steps.push({ gapless: revocationsGapless(store, classic.rootId)! });
{
	const r = revocationsSince(store, classic.rootId, 0);
	steps.push({ since: 0, expect: { seqs: seqsOf(r.entries), maxSeq: r.maxSeq } });
}

const doc = {
	comment: "SPEC 8.8: revocation entries (COSE, external_aad \"alligator/2 revoke\") and store per root. Generated with js/examples/revocation-vectors.ts.",
	roots: {
		classic: { rootId: toHex(classic.rootId) },
		pq: { rootId: toHex(pq.rootId), rootPqKey: toHex(pq.mldsa!.publicKey) },
		other: { rootId: toHex(other.rootId) },
	},
	cases: outCases,
	store: { root: toHex(classic.rootId), now: NOW.toISOString(), entries: Object.fromEntries(Object.entries(e).map(([k, v]) => [k, toHex(v)])), steps },
};
writeFileSync(out, JSON.stringify(doc, null, "\t") + "\n");
console.log(`revocation.json: ${outCases.length} cases (${outCases.filter((c) => c.valid).length} valid), ${steps.length} steps for the store`);
console.log(JSON.stringify(steps));
