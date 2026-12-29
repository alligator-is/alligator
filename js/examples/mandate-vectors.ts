/**
 * Generates vectors/mandate.json (SPEC 8.13, PLANUNG DK2 to DK19): valid and invalid mandates in
 * both profiles and at which times one holds.
 *
 *   node examples/mandate-vectors.ts ../spec/vectors/mandate.json
 */
import { writeFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { base32Encode, toHex } from "../src/bytes.ts";
import { decodeValue, encodeValue, type Value } from "../src/cbor.ts";
import { type Mandate, mandateHolds, mandateText, parseMandateText, readMandate, signMandate, verifyMandate } from "../src/mandate.ts";
import { createRoot, type Root, signRootCose } from "../src/roots.ts";

const out = process.argv[2] ?? "../spec/vectors/mandate.json";
const enc = (s: string) => new TextEncoder().encode(s);
const AAD = enc("alligator/2 mandate");
const seed = (b: number) => new Uint8Array(32).fill(b);
const roots = { classic: createRoot(seed(7), "classic"), pq: createRoot(seed(7), "pq") };
const partners = { classic: createRoot(seed(9), "classic"), pq: createRoot(seed(9), "pq") };
const { classic, pq } = roots;
const DAY = 86_400;
const FROM = 1798761600; // 2027-01-01
const UNTIL = FROM + 90 * DAY;
const nonce = new Uint8Array(16).fill(0x5a);
const scope = { prefixes: ["shop."], groups: ["org:partner"], maxDays: 30 };
const det = { deterministic: true };

type Fields = { version: Value; issuer: Value; partner: Value; scope: Value; from: Value; until: Value; nonce: Value };
const fields: Fields = { version: 1, issuer: classic.rootId, partner: partners.classic.rootId, scope: [["shop."], ["org:partner"], 30], from: FROM, until: UNTIL, nonce };
const payloadOf = (f: Partial<Fields> = {}, more: Value[] = []): Uint8Array => {
	const x = { ...fields, ...f };
	return encodeValue([x.version, x.issuer, x.partner, x.scope, x.from, x.until, x.nonce, ...more]);
};
/** Signed as the issuer would, whatever the payload says: a node has to look at the form itself. */
const signed = (f: Partial<Fields>, more: Value[] = [], root: Root = classic) => signRootCose(root, AAD, payloadOf(f, more), det);
const names = (n: number) => Array.from({ length: n }, (_, i) => `p${i}.`);

type Case = { name: string; entry: Uint8Array; issuerPqKey?: Uint8Array; valid: boolean };
const cases: Case[] = [];
const add = (name: string, entry: Uint8Array, valid: boolean, issuerPqKey?: Uint8Array) => cases.push({ name, entry, valid, ...(issuerPqKey ? { issuerPqKey } : {}) });
const form = (name: string, f: Partial<Fields>, more: Value[] = []) => add(`classic ${name}`, signed(f, more), false);

const grant = { partner: partners.classic.rootId, scope, from: FROM, until: UNTIL, nonce };
const grantPq = { ...grant, partner: partners.pq.rootId };
const pqKey = pq.mldsa!.publicKey;

// valid
add("classic", signMandate(classic, grant, det), true);
add("classic only groups", signMandate(classic, { ...grant, scope: { prefixes: [], groups: ["org:partner"], maxDays: 1 } }, det), true);
add("classic only prefixes", signMandate(classic, { ...grant, scope: { prefixes: ["shop.", "administration."], groups: [], maxDays: 7 } }, det), true);
add("classic 32 prefixes, 365 days", signMandate(classic, { ...grant, scope: { ...scope, prefixes: names(32) }, until: FROM + 365 * DAY }, det), true);
add("pq", signMandate(pq, grantPq, det), true, pqKey);

// invalid: the form, although the issuer signed it
form("version 2", { version: 2 });
form("version as text", { version: "1" });
form("8 elements", {}, [0]);
form("issuer is the partner", { partner: classic.rootId });
form("partner in profile pq", { partner: partners.pq.rootId });
form("partner without prefix", { partner: partners.classic.rootId.subarray(2) });
form("scope without maxDays", { scope: [["shop."], []] });
form("maxDays null", { scope: [["shop."], [], null] });
form("maxDays 0", { scope: [["shop."], [], 0] });
form("maxDays 31", { scope: [["shop."], [], 31] });
form("scope allows nothing", { scope: [[], [], 30] });
form("prefix empty (all methods)", { scope: [[""], [], 30] });
form("prefix admin.", { scope: [["shop.", "admin."], [], 30] });
form("prefix admin", { scope: [["admin"], [], 30] });
form("prefix admin.config.get", { scope: [["admin.config.get"], [], 30] });
form("prefix with a quote", { scope: [['shop"'], [], 30] });
form("prefix too long", { scope: [["a".repeat(129)], [], 30] });
form("prefix twice", { scope: [["shop.", "shop."], [], 30] });
form("33 prefixes", { scope: [names(33), [], 30] });
form("group empty", { scope: [[], [""], 30] });
form("group as number", { scope: [[], [1], 30] });
form("33 groups", { scope: [[], names(33), 30] });
form("from after until", { from: UNTIL, until: FROM });
form("from equals until", { until: FROM });
form("366 days", { until: FROM + 366 * DAY });
form("365 days and a second", { until: FROM + 365 * DAY + 1 });
form("until negative", { from: -2, until: -1 });
form("from as float -0.0", { from: -0, until: DAY });
form("nonce with 15 bytes", { nonce: nonce.subarray(1) });
form("nonce as text", { nonce: "0123456789abcdef" });
{
	const good = signMandate(classic, grant, det);
	const changed = good.slice();
	const i = good.length - 80; // in the nonce
	changed[i] = changed[i]! ^ 1;
	add("classic payload modified afterwards", changed, false);
	const [prot, , payload, sig] = decodeValue(good) as Value[];
	add("classic unprotected header not empty", encodeValue([prot!, new Map<number, Value>([[4, Uint8Array.of(1)]]), payload!, sig!]), false);
	add("classic one byte more", new Uint8Array([...good, 0]), false);
	// length of the signature with 2 instead of 1 byte (59 0040 instead of 58 40)
	add("classic non-canonical CBOR", new Uint8Array([...good.subarray(0, -66), 0x59, 0x00, 0x40, ...good.subarray(-64)]), false);
}
// the same with a length of the array in the payload that is too long for its value (98 07 instead of 87)
add("classic non-canonical payload", signRootCose(classic, AAD, new Uint8Array([0x98, 0x07, ...payloadOf().subarray(1)]), det), false);

// invalid: the signature
add("classic external_aad of a revocation", signRootCose(classic, enc("alligator/2 revoke"), payloadOf(), det), false);
add("classic without external_aad", signRootCose(classic, new Uint8Array(), payloadOf(), det), false);
add("classic signed by the partner", signRootCose(partners.classic, AAD, payloadOf(), det), false);
const pqFields = { issuer: pq.rootId, partner: partners.pq.rootId };
add("pq signed by the partner", signRootCose(partners.pq, AAD, payloadOf(pqFields), det), false, pqKey);
add("pq without the key of the issuer", signMandate(pq, grantPq, det), false);
add("pq with the key of the partner", signMandate(pq, grantPq, det), false, partners.pq.mldsa!.publicKey);
add("pq as COSE_Sign1", signRootCose({ ...pq, mldsa: undefined } as Root, AAD, payloadOf(pqFields)), false, pqKey);
{
	const p = payloadOf(pqFields);
	const body = new Uint8Array();
	const part = (alg: number, sign: (tbs: Uint8Array) => Uint8Array): Value => {
		const h = encodeValue(new Map<number, Value>([[1, alg]]));
		return [h, new Map(), sign(encodeValue(["Signature", body, h, AAD, p]))];
	};
	const ed = part(-8, (t) => ed25519.sign(t, pq.seed));
	const other = part(-49, (t) => ml_dsa65.sign(t, partners.pq.mldsa!.secretKey, { extraEntropy: false }));
	add("pq only the Ed25519 signature", encodeValue([body, new Map(), p, [ed]]), false, pqKey);
	add("pq ML-DSA with a foreign key", encodeValue([body, new Map(), p, [ed, other]]), false, pqKey);
}

/** What the other languages have to read. */
const shown = (m: Mandate, id: Uint8Array) => ({ issuer: toHex(m.issuer), partner: toHex(m.partner), scope: m.scope, from: m.from, until: m.until, nonce: toHex(m.nonce), id: toHex(id) });

const outCases = cases.map((c) => {
	let got: object | undefined;
	try {
		const r = verifyMandate(c.entry, c.issuerPqKey);
		got = shown(r.mandate, r.id);
	} catch {
		got = undefined;
	}
	if (!!got !== c.valid) throw new Error(`case "${c.name}": expected ${c.valid ? "valid" : "invalid"}`);
	// `form`: what a node sees before it looks at the signatures
	return { name: c.name, entry: toHex(c.entry), issuerPqKey: c.issuerPqKey ? toHex(c.issuerPqKey) : null, form: readMandate(c.entry) !== undefined, valid: c.valid, ...(got ? { mandate: got } : {}) };
});

// text form (11.2): only its structure counts, so any bytes will do for the invalid ones
const texts: { name: string; text: string; mandate?: string; issuerPqKey?: string | null }[] = [];
const text = (name: string, text: string, valid: boolean) => {
	let got: ReturnType<typeof parseMandateText> | undefined;
	try {
		got = parseMandateText(text);
	} catch {
		got = undefined;
	}
	if (!!got !== valid) throw new Error(`text "${name}": expected ${valid ? "valid" : "invalid"}`);
	texts.push({ name, text, ...(got ? { mandate: toHex(got.mandate), issuerPqKey: got.issuerPqKey ? toHex(got.issuerPqKey) : null } : {}) });
};
const [ofClassic, ofPq] = [mandateText({ mandate: cases[0]!.entry }), mandateText({ mandate: signMandate(pq, grantPq, det), issuerPqKey: pqKey })];
const bytes = new Uint8Array([1, 2]);
const written = (v: Value, more: number[] = []) => "alm1" + base32Encode(new Uint8Array([...encodeValue(v), ...more]));
text("classic", ofClassic, true);
text("pq with the key of the issuer", ofPq, true);
text("capital letters and whitespace", ` ${ofClassic.toUpperCase()}\r\n`, true);
text("prefix of a token", "alt1" + ofClassic.slice(4), false);
text("without prefix", ofClassic.slice(4), false);
text("empty list", written([]), false);
text("3 elements", written([bytes, bytes, bytes]), false);
text("text instead of bytes", written(["a"]), false);
text("no list", written(bytes), false);
text("bytes behind it", written([bytes], [0]), false);
text("a character that is not base32", written([bytes]) + "1", false);
text("only the prefix", "alm1", false);

const m = readMandate(cases[0]!.entry)!.mandate;
const holds = [FROM - 301, FROM - 300, FROM, UNTIL - 1, UNTIL, UNTIL + 1].map((now) => ({ now, holds: mandateHolds(m, now) }));

const doc = {
	comment: 'SPEC 8.13: mandates (COSE, external_aad "alligator/2 mandate"). Generated with js/examples/mandate-vectors.ts.',
	seeds: { issuer: toHex(classic.seed), partner: toHex(partners.classic.seed) },
	cases: outCases,
	holds,
	texts,
};
writeFileSync(out, `${JSON.stringify(doc, null, "\t")}\n`);
console.log(`${out}: ${cases.length} cases, ${cases.filter((c) => c.valid).length} valid, ${texts.length} texts`);
