import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { encodeValue } from "./cbor.ts";
import { createIdentity } from "./identity.ts";
import { createKeyRing, appKeyId, decodeKeyRing, encodeKeyRing, isExcluded, loadKeyRing, makeRenewal, renewalEntryFromValue, renewalEntryValue, type KeyRing, type RenewalSigner, renewalMark, resignRenewal, ringAt, saveKeyRing, takeRenewal, verifyRenewal } from "./renewals.ts";
import { createRoot } from "./roots.ts";

type Expect = { active: string; accept: string[]; next: { key: string; from: number } | null };
type Step = {
	take?: string;
	keys?: string[];
	trusted?: boolean;
	kept?: string[];
	make?: string;
	resign?: string;
	seed?: string;
	fast?: boolean;
	out?: string[];
	back?: string[];
	at?: number;
	excluded?: string;
	file?: string;
	now?: number;
	expect?: unknown;
};
type V = {
	keyIds: Array<{ appKey: string; id: string }>;
	marks: Array<{ id: string; who: string }>;
	renewals: Array<{ name: string; note: string; valid: boolean; renewal?: { signer: string; at: number; keys: Array<{ id: string; seq: number; from: number }>; marks: Array<{ who: string; at: number; out: boolean }> } }>;
	rings: Array<{ name: string; start: string; steps: Step[] }>;
	orders: Array<{ name: string; start: string; renewals: Array<{ note: string; keys: string[] }>; now: number; at: Array<{ now: number; expect: Expect }>; excluded: Array<{ id: string; expect: boolean }>; kept: string[] }>;
};
const load = (name: string) => JSON.parse(readFileSync(new URL(`../../spec/vectors/${name}`, import.meta.url), "utf8"));
const v = load("renewal.json") as V;
const seeded = (hex: string): RenewalSigner => ({ root: createRoot(fromHex(hex), "classic") });
const yes = () => true;
const state = (r: KeyRing, now: number) => ({ next: null, ...ringAt(r, now) });
const notes = (r: KeyRing) => r.renewals.map((x) => toHex(x.entry.note));

test("vectors: IDs of keys and marks (2.6)", () => {
	for (const c of v.keyIds) assert.equal(toHex(appKeyId(c.appKey)), c.id, c.appKey);
	for (const c of v.marks) assert.equal(toHex(renewalMark(fromHex(c.id))), c.who);
});

test("vectors: check renewals", () => {
	for (const c of v.renewals) {
		const got = verifyRenewal({ note: fromHex(c.note) });
		assert.equal(!!got, c.valid, c.name);
		if (!got) continue;
		const plain = { signer: toHex(got.signer), at: got.at, keys: got.keys.map((k) => ({ ...k, id: toHex(k.id) })), marks: got.marks.map((m) => ({ ...m, who: toHex(m.who) })) };
		assert.deepEqual(plain, c.renewal, c.name);
	}
});

test("vectors: renewals of pq roots", () => {
	const pq = load("renewal-pq.json") as { cases: Array<{ name: string; note: string; rootPqKey: string | null; valid: boolean }> };
	for (const c of pq.cases) assert.equal(!!verifyRenewal({ note: fromHex(c.note), ...(c.rootPqKey ? { rootPqKey: fromHex(c.rootPqKey) } : {}) }), c.valid, c.name);
});

test("vectors: rings step by step", () => {
	for (const c of v.rings) {
		const r = createKeyRing(c.start);
		c.steps.forEach((s, i) => {
			const at = `${c.name}, step ${i}`;
			if (s.take !== undefined) {
				assert.equal(takeRenewal(r, { note: fromHex(s.take) }, s.keys!, s.now!, () => s.trusted!), s.expect, at);
				assert.deepEqual(notes(r), s.kept, at);
			} else if (s.make !== undefined) {
				const m = makeRenewal(r, seeded(s.seed!), s.now!, { fast: s.fast!, out: s.out!.map(fromHex), back: s.back!.map(fromHex) }, s.make);
				assert.equal(toHex(m.entry.note), s.expect, at);
			} else if (s.resign !== undefined) assert.equal(toHex(resignRenewal(r, seeded(s.resign), s.now!).note), s.expect, at);
			else if (s.at !== undefined) assert.deepEqual(state(r, s.at), s.expect, at);
			else if (s.excluded !== undefined) assert.equal(isExcluded(r, fromHex(s.excluded)), s.expect, at);
			else {
				assert.equal(toHex(encodeKeyRing(r)), s.file, at);
				assert.equal(toHex(encodeKeyRing(decodeKeyRing(fromHex(s.file!), c.start))), s.file, at);
			}
		});
	}
});

function permutations<T>(a: T[]): T[][] {
	return a.length < 2 ? [a] : a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
}

test("vectors: the order in which renewals arrive changes nothing", () => {
	for (const c of v.orders) {
		for (const p of permutations(c.renewals)) {
			const r = createKeyRing(c.start);
			for (let round = 0; round < p.length; round++) for (const x of p) takeRenewal(r, { note: fromHex(x.note) }, x.keys, c.now, yes);
			for (const e of c.at) assert.deepEqual(state(r, e.now), e.expect, c.name);
			for (const e of c.excluded) assert.equal(isExcluded(r, fromHex(e.id)), e.expect, c.name);
			assert.deepEqual(notes(r), c.kept, c.name);
		}
	}
});

const NOW = 1_800_000_000_000;

test("a pq root and a peer of profile pq sign; what travels with it", () => {
	const root = createRoot(new Uint8Array(32).fill(1), "pq");
	const id = createIdentity(new Uint8Array(32).fill(2), "pq");
	const token = { token: new Uint8Array([1, 2]), seal: new Uint8Array([3]), rootPqKey: new Uint8Array([4]) };
	const r = createKeyRing("start");
	const a = makeRenewal(r, { root }, NOW, { out: [id.peerId, root.rootId] });
	assert.match(a.key, /^[a-z2-7]{26}$/);
	const over = (e: typeof a.entry) => renewalEntryFromValue(renewalEntryValue(e))!;
	assert.deepEqual(over(a.entry), a.entry);
	assert.equal(takeRenewal(r, { note: a.entry.note }, [a.key], NOW, yes), "invalid", "without the ML-DSA key");
	assert.equal(takeRenewal(r, { ...a.entry, token }, [a.key], NOW, yes), "invalid", "a root needs no token");
	assert.equal(takeRenewal(r, over(a.entry), [a.key], NOW, yes), "ok");
	assert.ok(isExcluded(r, id.peerId) && isExcluded(r, root.rootId));
	const b = makeRenewal(r, { identity: id, token }, NOW + 1);
	assert.deepEqual(over(b.entry), b.entry);
	let asked: Uint8Array | undefined;
	assert.equal(takeRenewal(r, over(b.entry), [b.key], NOW + 1, (x, e) => ((asked = x.signer), e.token !== undefined)), "ok");
	assert.deepEqual(asked, id.peerId);
	for (const bad of [null, [], [a.entry.note], [a.entry.note, null], [a.entry.note, [], null], [a.entry.note, null, 1], ["x", null, null], [a.entry.note, null, null, null]]) assert.equal(renewalEntryFromValue(bad as never), undefined);
});

test("a changed byte anywhere makes a renewal invalid", () => {
	const r = createKeyRing("start");
	const { note } = makeRenewal(r, seeded("07".repeat(32)), NOW, { out: [new Uint8Array([1])] }).entry;
	for (let i = 0; i < note.length; i++) {
		const other = note.slice();
		other[i]! ^= 1 << (i % 8);
		assert.equal(verifyRenewal({ note: other }), undefined, `byte ${i}`);
	}
});

test("renewals.key: written and read, readable only for the user", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-renew-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "renewals.key");
	assert.deepEqual(loadKeyRing(file, "start"), createKeyRing("start"), "missing");
	const r = createKeyRing("start");
	const m = makeRenewal(r, seeded("07".repeat(32)), NOW);
	takeRenewal(r, m.entry, [m.key], NOW, yes);
	saveKeyRing(file, r);
	if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
	const got = loadKeyRing(file, "start");
	assert.deepEqual(state(got, NOW + 8 * 86_400_000), state(r, NOW + 8 * 86_400_000));
	// invited later: the appKey of the settings is already the new one
	assert.equal(ringAt(loadKeyRing(file, m.key), NOW + 8 * 86_400_000).active, m.key);
	// the appKey was replaced by hand: another network, the renewals do not count
	assert.deepEqual(loadKeyRing(file, "other"), createKeyRing("other"));
	saveKeyRing(file, createKeyRing("start"));
	assert.deepEqual(loadKeyRing(file, "other"), createKeyRing("other"), "nor does the old key in a file without renewals");
});

test("a broken renewals.key is an error, not a ring without renewals", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-renew-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "renewals.key");
	const r = createKeyRing("start");
	const m = makeRenewal(r, seeded("07".repeat(32)), NOW);
	takeRenewal(r, m.entry, [m.key], NOW, yes);
	const whole = encodeKeyRing(r);
	const id = appKeyId("start");
	const entry = renewalEntryValue(m.entry);
	const cases: Array<[string, Uint8Array]> = [
		["empty", new Uint8Array()],
		["cut", whole.subarray(0, whole.length - 1)],
		["another version", encodeValue([2, id, [], []])],
		["no ID", encodeValue([1, null, [], []])],
		["renewal with a wrong signature", encodeValue([1, id, [[new Uint8Array([1, 2]), null, null]], []])],
		["the newest key is missing", encodeValue([1, id, [entry], ["start"]])],
		["a key is not text", encodeValue([1, id, [entry], [m.key, 1]])],
		["too many renewals", encodeValue([1, id, Array(17).fill(entry), [m.key]])],
	];
	for (const [name, b] of cases) {
		writeFileSync(file, b);
		assert.throws(() => loadKeyRing(file, "start"), { code: "renewals" }, name);
	}
});
