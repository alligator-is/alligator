import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { equalBytes, fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { type Mandate, MAX_MANDATE_SIZE, mandateHolds, mandateText, parseMandateText, readMandate, signMandate, verifyMandate } from "./mandate.ts";
import { createRoot } from "./roots.ts";

type Shown = { issuer: string; partner: string; scope: Mandate["scope"]; from: number; until: number; nonce: string; id: string };
type V = {
	seeds: { issuer: string; partner: string };
	cases: { name: string; entry: string; issuerPqKey: string | null; form: boolean; valid: boolean; mandate?: Shown }[];
	holds: { now: number; holds: boolean }[];
	texts: { name: string; text: string; mandate?: string; issuerPqKey?: string | null }[];
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/mandate.json", import.meta.url), "utf8")) as V;
const shown = (r: { mandate: Mandate; id: Uint8Array }): Shown => {
	const { mandate: m, id } = r;
	return { issuer: toHex(m.issuer), partner: toHex(m.partner), scope: m.scope, from: m.from, until: m.until, nonce: toHex(m.nonce), id: toHex(id) };
};

test("mandate: the vectors, form and signatures", () => {
	for (const c of v.cases) {
		const entry = fromHex(c.entry);
		const check = () => verifyMandate(entry, c.issuerPqKey ? fromHex(c.issuerPqKey) : undefined);
		assert.equal(readMandate(entry) !== undefined, c.form, c.name);
		if (c.valid) assert.deepEqual(shown(check()), c.mandate, c.name);
		else assert.throws(check, (e) => isAlligatorError(e, "mandate"), c.name);
	}
});

test("mandate: when one holds", () => {
	const { mandate } = readMandate(fromHex(v.cases[0]!.entry))!;
	for (const h of v.holds) assert.equal(mandateHolds(mandate, h.now), h.holds, String(h.now));
});

test("mandate: issued in both profiles, each with an ID of its own", () => {
	for (const profile of ["classic", "pq"] as const) {
		const root = createRoot(fromHex(v.seeds.issuer), profile);
		const partner = createRoot(fromHex(v.seeds.partner), profile).rootId;
		const grant = { partner, scope: { prefixes: ["shop."], groups: [], maxDays: 30 }, from: 1000, until: 2000 };
		const [a, b] = [signMandate(root, grant), signMandate(root, grant)].map((x) => verifyMandate(x, root.mldsa?.publicKey));
		assert.deepEqual(a!.mandate.scope, grant.scope);
		assert.ok(equalBytes(a!.mandate.issuer, root.rootId) && equalBytes(a!.mandate.partner, partner));
		assert.equal(a!.id.length, 64);
		assert.notEqual(toHex(a!.id), toHex(b!.id));
	}
});

test("mandate: nothing is signed that no node accepts, and nothing large is read", () => {
	const root = createRoot(fromHex(v.seeds.issuer), "classic");
	const partner = createRoot(fromHex(v.seeds.partner), "classic").rootId;
	const good = { partner, scope: { prefixes: ["shop."], groups: ["org:partner"], maxDays: 30 }, from: 1000, until: 2000 };
	const scope = (s: Partial<Mandate["scope"]>) => ({ ...good, scope: { ...good.scope, ...s } });
	for (const g of [scope({ prefixes: [""] }), scope({ prefixes: ["admin."] }), scope({ maxDays: 31 }), scope({ prefixes: [], groups: [] }), { ...good, until: 1000 }, { ...good, until: 1000 + 366 * 86_400 }, { ...good, partner: root.rootId }]) {
		assert.throws(() => signMandate(root, g), (e) => isAlligatorError(e, "mandate"));
	}
	assert.equal(readMandate(new Uint8Array(MAX_MANDATE_SIZE + 1)), undefined);
});

test("mandate: text form (11.2)", () => {
	for (const c of v.texts) {
		if (c.mandate === undefined) {
			assert.throws(() => parseMandateText(c.text), (e) => isAlligatorError(e, "mandate-text") || isAlligatorError(e, "cbor"), c.name);
			continue;
		}
		const b = parseMandateText(c.text);
		assert.deepEqual([toHex(b.mandate), b.issuerPqKey ? toHex(b.issuerPqKey) : null], [c.mandate, c.issuerPqKey], c.name);
		assert.equal(mandateText(b), c.text.trim().toLowerCase(), c.name);
	}
});
