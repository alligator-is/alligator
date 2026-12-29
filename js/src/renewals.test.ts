import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { equalBytes, fromHex, toHex } from "./bytes.ts";
import { decodeValue, encodeValue } from "./cbor.ts";
import { createIdentity } from "./identity.ts";
import { decodeKeyTodo, encodeKeyTodo } from "./key-todo.ts";
import { createKeyRing, appKeyId, decodeKeyRing, encodeKeyRing, isExcluded, loadKeyRing, makeRenewal, missesExclusion, renewalEntryFromValue, renewalEntryValue, renewalId, type KeyRing, type RenewalSigner, renewalMark, resignRenewal, ringAt, saveKeyRing, sayAll, takeRenewal, verifyRenewal } from "./renewals.ts";
import { createRoot } from "./roots.ts";
import { bundleFromValue } from "./token.ts";

type Expect = { active: string; accept: string[]; next: { key: string; from: number } | null };
type Step = {
	take?: string;
	keys?: string[];
	trusted?: boolean;
	by?: string[];
	firm?: string[];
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
	missing?: boolean;
	now?: number;
	expect?: unknown;
};
type V = {
	keyIds: Array<{ appKey: string; id: string }>;
	marks: Array<{ id: string; who: string }>;
	renewals: Array<{ name: string; note: string; valid: boolean; token?: string; id?: string; renewal?: { signer: string; at: number; keys: Array<{ id: string; seq: number; from: number }>; marks: Array<{ who: string; at: number; out: boolean; own: boolean }> } }>;
	rings: Array<{ name: string; start: string; steps: Step[] }>;
	orders: Array<{ name: string; start: string; renewals: Array<{ note: string; keys: string[] }>; now: number; at: Array<{ now: number; expect: Expect }>; excluded: Array<{ id: string; expect: boolean }>; kept: string[] }>;
	todos: Array<{ name: string; hex: string; valid: boolean; guest?: boolean; founder?: boolean; old?: boolean; peers?: Array<{ peer: string; since: number; state: number }> }>;
};
const load = (name: string) => JSON.parse(readFileSync(new URL(`../../spec/vectors/${name}`, import.meta.url), "utf8"));
const v = load("renewal.json") as V;
const seeded = (hex: string): RenewalSigner => ({ root: createRoot(fromHex(hex), "classic") });
const yes = () => true;
const state = (r: KeyRing, now: number) => ({ next: null, ...ringAt(r, now) });
const kept = (r: KeyRing) => r.renewals.map((x) => toHex(renewalId(x.entry.note)));

test("vectors: IDs of keys and marks (2.6)", () => {
	for (const c of v.keyIds) assert.equal(toHex(appKeyId(c.appKey)), c.id, c.appKey);
	for (const c of v.marks) assert.equal(toHex(renewalMark(fromHex(c.id))), c.who);
});

test("vectors: check renewals", () => {
	for (const c of v.renewals) {
		const token = c.token && bundleFromValue(decodeValue(fromHex(c.token)));
		const got = verifyRenewal({ note: fromHex(c.note), ...(token ? { token } : {}) });
		assert.equal(!!got, c.valid, c.name);
		if (!got) continue;
		const plain = { signer: toHex(got.signer), at: got.at, keys: got.keys.map((k) => ({ ...k, id: toHex(k.id) })), marks: got.marks.map((m) => ({ ...m, who: toHex(m.who) })) };
		assert.deepEqual(plain, c.renewal, c.name);
		assert.equal(toHex(renewalId(fromHex(c.note))), c.id, c.name);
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
				assert.equal(takeRenewal(r, { note: fromHex(s.take) }, s.keys!, s.now!, () => s.trusted! && { by: s.by!.map(fromHex), firm: s.firm!.map(fromHex) }), s.expect, at);
				assert.deepEqual(kept(r), s.kept, at);
			} else if (s.make !== undefined) {
				if (s.expect === null) {
					assert.throws(() => makeRenewal(r, seeded(s.seed!), s.now!, {}, s.make), /from the future/, at);
					return;
				}
				const m = makeRenewal(r, seeded(s.seed!), s.now!, { fast: s.fast!, out: s.out!.map(fromHex), back: s.back!.map(fromHex), firm: s.firm!.map(fromHex) }, s.make);
				assert.equal(toHex(m.entry.note), s.expect, at);
			} else if (s.resign !== undefined) assert.equal(toHex(resignRenewal(r, seeded(s.resign), s.now!).note), s.expect, at);
			else if (s.at !== undefined) {
				assert.deepEqual(state(r, s.at), s.expect, at);
				assert.equal(missesExclusion(r, s.at), s.missing, at);
			}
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
			assert.deepEqual(kept(r), c.kept, c.name);
		}
	}
});

test("vectors: renewals.todo", () => {
	const states = ["wait", "soon", "done"] as const;
	for (const c of v.todos) {
		if (!c.valid) assert.throws(() => decodeKeyTodo(fromHex(c.hex)), /renewals\.todo is broken/, c.name);
		else {
			const want = { guest: c.guest!, founder: c.founder!, peers: c.peers!.map((p) => ({ peer: fromHex(p.peer), since: p.since, state: states[p.state]! })) };
			assert.deepEqual(decodeKeyTodo(fromHex(c.hex)), want, c.name);
			// the form before 0.163 is read, never written
			if (c.old) assert.equal(toHex(encodeKeyTodo(want)).slice(0, 4), "8402", c.name);
			else assert.equal(toHex(encodeKeyTodo(want)), c.hex, c.name);
		}
	}
});

const NOW = 1_800_000_000_000;

test("a pq root and a peer of profile pq sign; what travels with it", () => {
	const root = createRoot(new Uint8Array(32).fill(1), "pq");
	const id = createIdentity(new Uint8Array(32).fill(2), "pq");
	const token = { token: new Uint8Array([1, 2]), seal: new Uint8Array(3309).fill(3), rootPqKey: new Uint8Array(1952).fill(4) };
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

/** Marks as IDs: which numbers a list of made-up peers has. */
const made = (i: number) => new Uint8Array(34).fill(i >> 8, 0, 17).fill(i & 255, 17);
const rootOf = (hex: string): Uint8Array => createRoot(fromHex(hex.repeat(32)), "classic").rootId;
/** A renewal made without knowing any other. */
const alone = (seed: string, now: number, out: Uint8Array[]) => makeRenewal(createKeyRing("start"), seeded(seed.repeat(32)), now, { out });

test("what is left of a signer: at most 1000 exclusions, first those of its last renewal, then the latest", () => {
	const r = createKeyRing("start");
	const many = (from: number) => Array.from({ length: 600 }, (_, i) => made(from + i));
	for (const [k, from] of [0, 600].entries()) {
		const m = alone("21", NOW + k, many(from));
		assert.equal(takeRenewal(r, m.entry, [m.key], NOW, yes), "ok");
	}
	const { entry, key } = makeRenewal(r, seeded("07".repeat(32)), NOW + 10, { out: [rootOf("21")] });
	assert.equal(takeRenewal(r, entry, [key], NOW + 10, yes), "ok");
	assert.deepEqual([r.renewals.length, r.left.map((l) => l.marks.length)], [1, [1000]]);
	assert.ok(many(600).every((p) => isExcluded(r, p)), "the last renewal in full");
	assert.equal(verifyRenewal(entry)!.marks.length, 1000);
	assert.equal(many(0).filter((p) => isExcluded(r, p)).length, 400);
	assert.deepEqual(decodeKeyRing(encodeKeyRing(r), "start").left, r.left);
	// the own words of the signers stay, although the copies are newer
	const mark = (i: number, own: boolean) => ({ who: renewalMark(made(i)), at: NOW - (own ? 1000 : 0), own });
	r.left = [{ by: renewalMark(rootOf("22")), marks: Array.from({ length: 1200 }, (_, i) => mark(5000 + i, i >= 600)) }];
	const next = makeRenewal(r, seeded("07".repeat(32)), NOW + 20);
	assert.equal(takeRenewal(r, next.entry, [next.key], NOW + 20, yes), "ok");
	const row = r.left.find((l) => equalBytes(l.by, renewalMark(rootOf("22"))))!.marks;
	assert.deepEqual([row.length, row.filter((m) => m.own).length], [1000, 600]);
});

test("own words that are left stay, although a renewal of the same signer leaves later with 1000 newer copies", () => {
	const [r, src] = [createKeyRing("start"), createKeyRing("start")];
	const by = renewalMark(rootOf("22"));
	r.left = [{ by, marks: Array.from({ length: 600 }, (_, i) => ({ who: renewalMark(made(5000 + i)), at: NOW - 1000, own: true })) }];
	const said = alone("21", NOW, Array.from({ length: 1000 }, (_, i) => made(i)));
	assert.equal(takeRenewal(src, said.entry, [said.key], NOW, yes), "ok");
	const copies = makeRenewal(src, seeded("22".repeat(32)), NOW + 1);
	assert.deepEqual(verifyRenewal(copies.entry)!.marks.filter((m) => !m.own).length, 1000);
	assert.equal(takeRenewal(r, copies.entry, [copies.key], NOW + 1, yes), "ok");
	const next = makeRenewal(r, seeded("07".repeat(32)), NOW + 10, { out: [rootOf("22")] });
	assert.equal(takeRenewal(r, next.entry, [next.key], NOW + 10, yes), "ok");
	assert.deepEqual([r.renewals.length, r.left.length], [1, 1], "the renewal with the copies has left");
	assert.deepEqual([r.left[0]!.marks.length, r.left[0]!.marks.filter((m) => m.own).length], [1000, 600]);
});

test("what is only left of others is not missing in the renewals; whoever signs would say it", () => {
	const r = createKeyRing("start");
	const m = alone("07", NOW, [made(1)]);
	assert.equal(takeRenewal(r, m.entry, [m.key], NOW, yes), "ok");
	r.left = [{ by: renewalMark(made(9)), marks: [{ who: renewalMark(made(2)), at: NOW, own: true }] }];
	const all = r.renewals.map((x) => x.renewal);
	assert.deepEqual([sayAll(r, all, NOW), sayAll(r, all, NOW, seeded("07".repeat(32)))], [true, false]);
});

test("the key of a thief goes with its renewal", () => {
	const r = createKeyRing("start");
	const [thief, honest] = [alone("21", NOW, []), alone("07", NOW + 1, [rootOf("21")])];
	assert.equal(takeRenewal(r, thief.entry, [thief.key], NOW + 1, yes), "ok");
	assert.equal(takeRenewal(r, honest.entry, [honest.key], NOW + 1, yes), "ok");
	assert.deepEqual([...r.keys.values()].map((k) => k.key), [honest.key]);
	assert.throws(() => makeRenewal(r, seeded("21".repeat(32)), NOW, { out: Array.from({ length: 1000 }, (_, i) => made(i)) }), /at most 1000/);
});

test("what is left is at most 16000 exclusions: everybody may keep equally many", () => {
	const r = createKeyRing("start");
	const first = alone("21", NOW, []);
	assert.equal(takeRenewal(r, first.entry, [first.key], NOW, yes), "ok");
	const mark = (i: number, at: number) => ({ who: renewalMark(made(i)), at, own: true });
	// 17 have excluded 1000 each, the later ones with the smaller number, and one only two
	const row = (i: number) => (i === 5 ? [mark(5, NOW - 5000), mark(6, NOW - 6000)] : Array.from({ length: 1000 }, (_, k) => mark(1000 * (i + 1) + k, NOW - k)));
	r.left = Array.from({ length: 18 }, (_, i) => ({ by: renewalMark(made(100 + i)), marks: row(i) }));
	const { entry, key } = makeRenewal(r, seeded("07".repeat(32)), NOW, {});
	assert.equal(takeRenewal(r, entry, [key], NOW + 1, yes), "ok");
	const of = (i: number) => r.left.find((l) => equalBytes(l.by, renewalMark(made(100 + i))))!.marks.length;
	assert.deepEqual([r.left.length, of(5), of(0), of(17)], [18, 2, 941, 941], "17 * 941 + 2 = 15999");
	assert.ok(isExcluded(r, made(5)) && isExcluded(r, made(6)));
	const own = new Set(verifyRenewal(entry)!.marks.map((m) => toHex(m.who)));
	const out = (k: number) => isExcluded(r, made(1000 + k)) && !own.has(toHex(renewalMark(made(1000 + k))));
	assert.deepEqual([out(940), out(941)], [true, false], "the latest stay");
	assert.deepEqual(decodeKeyRing(encodeKeyRing(r), "start").left, r.left);
});

test("a full renewal is a reason for another one only if its signer did not know who says more", () => {
	const root = seeded("07".repeat(32));
	const [r, other] = [createKeyRing("start"), createKeyRing("start")];
	for (const [k, seed] of ["21", "22"].entries()) {
		const m = alone(seed, NOW + k, Array.from({ length: 700 }, (_, i) => made(700 * k + i)));
		assert.equal(takeRenewal(r, m.entry, [m.key], NOW + k, yes), "ok");
	}
	const say = (ring: KeyRing, now: number, c: object = {}) => {
		const m = makeRenewal(ring, root, now, c);
		assert.equal(takeRenewal(ring, m.entry, [m.key], now, yes), "ok");
		return m;
	};
	// two that do not know each other
	assert.equal(missesExclusion(r, NOW), true);
	// one that knows both cannot name all 1400: that is enough
	say(r, NOW + 10);
	assert.equal(missesExclusion(r, NOW + 10), false);
	assert.equal(missesExclusion(r, NOW + 100 * 86_400_000), false, "nor once the keys of the others no longer apply");
	const late = say(other, NOW + 5, { out: [made(5000)] });
	assert.equal(takeRenewal(r, late.entry, [late.key], NOW + 20, yes), "ok");
	assert.equal(missesExclusion(r, NOW + 20), true);
	assert.equal(missesExclusion(r, NOW + 100 * 86_400_000), false, "a new one would not name its key any more either");
	say(r, NOW + 30);
	assert.equal(missesExclusion(r, NOW + 30), false);
	assert.ok(isExcluded(r, made(5000)));
});

test("a full renewal: what its signer knew and left out is no reason for another one", () => {
	const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => made(from + i));
	const [r, other] = [createKeyRing("start"), createKeyRing("start")];
	const first = alone("23", NOW - 5, []);
	const early = alone("22", NOW, many(0, 400));
	for (const ring of [r, other]) for (const m of [first, early]) assert.equal(takeRenewal(ring, m.entry, [m.key], NOW, yes), "ok");
	for (const [k, seed] of ["22", "21"].entries()) {
		const m = alone(seed, NOW + 1 + k, many(1000 * (k + 1), 700));
		assert.equal(takeRenewal(r, m.entry, [m.key], NOW + 20, yes), "ok");
	}
	const say = (now: number) => {
		const m = makeRenewal(r, seeded("07".repeat(32)), now);
		assert.equal(takeRenewal(r, m.entry, [m.key], now, yes), "ok");
		return verifyRenewal(m.entry)!.marks;
	};
	const has = (marks: Array<{ who: Uint8Array }>) => marks.some((m) => equalBytes(m.who, renewalMark(made(0))));
	const full = say(NOW + 10);
	assert.deepEqual([full.length, has(full), isExcluded(r, made(0))], [1000, false, true], "full, without the early ones");
	// somebody else says it as well, with a key the full one names: its signer knew
	const again = resignRenewal(other, seeded("23".repeat(32)), NOW + 3);
	assert.equal(takeRenewal(r, again!, [], NOW + 20, yes), "ok");
	assert.equal(missesExclusion(r, NOW + 20), false);
	assert.ok(has(say(NOW + 30)), "the next renewal names it");
});

test("excluded and readmitted at the same time: excluded; readmitted later: counts again", () => {
	const r = createKeyRing("start");
	const nine = rootOf("29");
	const say = (seed: string, now: number, c: object) => {
		const m = makeRenewal(createKeyRing("start"), seeded(seed.repeat(32)), now, c);
		assert.equal(takeRenewal(r, m.entry, [m.key], NOW + 5, yes), "ok");
	};
	say("29", NOW - 10, { out: [made(1)], back: [made(2)] });
	say("21", NOW, { back: [nine] });
	say("22", NOW, { out: [nine] });
	assert.deepEqual([isExcluded(r, nine), r.renewals.length, r.left.map((l) => l.marks.length)], [true, 2, [1]]);
	say("29", NOW + 1, {}); // what is taken last stays in any case
	say("21", NOW + 2, { back: [nine] });
	say("29", NOW + 3, {});
	assert.deepEqual([isExcluded(r, nine), r.renewals.length], [false, 5]);
});

test("the own word of a signer stays, although a renewal of the same signer has it as a copy", () => {
	const [r, second, third] = [createKeyRing("start"), createKeyRing("start"), createKeyRing("start")];
	const one = seeded("21".repeat(32));
	const first = makeRenewal(r, one, NOW, { out: [made(72)] });
	for (const ring of [r, second]) assert.equal(takeRenewal(ring, first.entry, [first.key], NOW, yes), "ok");
	const copied = makeRenewal(second, seeded("22".repeat(32)), NOW + 1);
	assert.equal(takeRenewal(third, copied.entry, [copied.key, first.key], NOW + 1, yes), "ok");
	// it no longer knows that the word is its own, e.g. after its folder was lost
	const later = makeRenewal(third, one, NOW + 2);
	assert.equal(takeRenewal(r, later.entry, [later.key], NOW + 2, yes), "ok");
	const who = renewalMark(made(72));
	assert.deepEqual(r.renewals.map((x) => x.renewal.marks), [[{ who, at: NOW, out: true, own: false }]]);
	assert.deepEqual(r.left, [{ by: renewalMark(rootOf("21")), marks: [{ who, at: NOW, own: true }] }]);
});

test("renewals.key: written and read, readable only for the user", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-renew-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "renewals.key");
	assert.deepEqual(loadKeyRing(file, "start"), createKeyRing("start"), "missing");
	const r = createKeyRing("start");
	const m = makeRenewal(r, seeded("07".repeat(32)), NOW);
	takeRenewal(r, m.entry, [m.key], NOW, yes);
	mkdirSync(`${file}.tmp`); // each one writes under a name of its own
	saveKeyRing(file, r);
	mkdirSync(join(dir, "full", "renewals.key", "x"), { recursive: true });
	assert.throws(() => saveKeyRing(join(dir, "full", "renewals.key"), r));
	assert.deepEqual(readdirSync(join(dir, "full")), ["renewals.key"], "nothing is left over from an attempt");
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
	const foreign = renewalEntryValue(makeRenewal(createKeyRing("another"), seeded("07".repeat(32)), NOW).entry);
	const key = [m.key, NOW];
	const cases: Array<[string, Uint8Array]> = [
		["empty", new Uint8Array()],
		["cut", whole.subarray(0, whole.length - 1)],
		["another version", encodeValue([1, id, [], [], [], null])],
		["no ID", encodeValue([2, null, [], [], [], null])],
		["renewal with a wrong signature", encodeValue([2, id, [[[new Uint8Array([1, 2]), null, null], []]], [], [], null])],
		["no key that a renewal names", encodeValue([2, id, [[foreign, []]], [["other", 0]], [], null])],
		["a key is not text", encodeValue([2, id, [[entry, []]], [key, [1, 0]], [], null])],
		["a key without a time", encodeValue([2, id, [[entry, []]], [[m.key]], [], null])],
		["a key since a negative time", encodeValue([2, id, [[entry, []]], [[m.key, -1]], [], null])],
		["the last key is not there", encodeValue([2, id, [[entry, []]], [key], [], [renewalId(m.entry.note), 0, 0]])],
		["the last key without a time", encodeValue([2, id, [[entry, []]], [key], [], [appKeyId(m.key)]])],
		["nothing about the last key", encodeValue([2, id, [[entry, []]], [key], []])],
		["too many renewals", encodeValue([2, id, Array(17).fill([entry, []]), [key], [], null])],
		["a renewal without a path", encodeValue([2, id, [entry], [key], [], null])],
		["a path that is too long", encodeValue([2, id, [[entry, Array(17).fill(id)]], [key], [], null])],
		["nothing about what is left", encodeValue([2, id, [[entry, []]], [key], null, null])],
		["left by nobody", encodeValue([2, id, [[entry, []]], [key], [[null, []]], null])],
		["left without a time", encodeValue([2, id, [[entry, []]], [key], [[id, [[id]]]], null])],
		["left with a negative time", encodeValue([2, id, [[entry, []]], [key], [[id, [[id, -1, true]]]], null])],
		["left without whose word it was", encodeValue([2, id, [[entry, []]], [key], [[id, [[id, NOW]]]], null])],
		["left with a mark that is too short", encodeValue([2, id, [[entry, []]], [key], [[id, [[id.subarray(1), NOW, true]]]], null])],
		["too many left by one", encodeValue([2, id, [[entry, []]], [key], [[id, Array(1001).fill([id, NOW, true])]], null])],
		["left by too many", encodeValue([2, id, [[entry, []]], [key], Array(16_001).fill([id, []]), null])],
	];
	writeFileSync(file, encodeValue([2, id, [[entry, [id]]], [key], [[id, [[id, NOW, true]]]], null]));
	assert.deepEqual([loadKeyRing(file, "start").renewals.length, loadKeyRing(file, "start").left], [1, [{ by: id, marks: [{ who: id, at: NOW, own: true }] }]]);
	for (const [name, b] of cases) {
		writeFileSync(file, b);
		assert.throws(() => loadKeyRing(file, "start"), { code: "renewals" }, name);
	}
});
