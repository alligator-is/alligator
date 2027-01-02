import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAccess, tokenRefsOf } from "./access.ts";
import { createAuthorizer, heldGroups, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import {
	balancedCall,
	balancedDuplex,
	balancedNotify,
	balancedSink,
	balancedSource,
	balancerCandidates,
	closeBalancer,
	createBalancer,
	needsFor,
	outcomeOf,
} from "./distribute.ts";
import { createIdentity } from "./identity.ts";
import { KIND } from "./manifest.ts";
import { createRoot, issueToken, rootIdText, tokenText } from "./roots.ts";
import { heldDir, saveHeld } from "./node.ts";
import { callError, closeRpc, invokeName, isCallError, serveRpc, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { runNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const RIGHTS = ["work", "count", "sum", "pipe", "ping"];

/** A provider named `name`: `work` answers its name, or what `fail` says. */
async function provider(t: T, s: number, name: string, opts: { fail?: () => number | undefined; load?: boolean; hw?: unknown; idempotent?: boolean; held?: TokenBundle[] } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-dist-"));
	writeFileSync(join(dir, "node.seed"), toHex(seed(s)) + "\n");
	for (const b of opts.held ?? []) saveHeld(heldDir(join(dir, "node.json")), b);
	writeFileSync(
		join(dir, "node.json"),
		JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, load: opts.load ?? true, hw: opts.hw ?? null }),
	);
	const seen: Value[] = [];
	const methods: ServiceMethod[] = [
		{
			name: "work",
			id: 8,
			describe: { idempotent: opts.idempotent ?? false },
			handler: () => {
				const f = opts.fail?.();
				if (f !== undefined) throw callError(f);
				return name;
			},
		},
		{
			name: "count",
			id: 9,
			kind: KIND.output,
			stream: async (_c, _in, out) => {
				const f = opts.fail?.();
				if (f !== undefined) throw callError(f);
				for (let i = 0; i < 3; i++) await out(`${name}${i}`);
				return name;
			},
		},
		{
			name: "sum",
			id: 10,
			kind: KIND.input,
			stream: async (_c, input) => {
				let n = 0;
				for await (const v of input) n += Number(v);
				return `${name}:${n}`;
			},
		},
		{
			name: "pipe",
			id: 11,
			kind: KIND.duplex,
			stream: async (_c, input, out) => {
				for await (const v of input) await out(`${name}:${String(v)}`);
				return name;
			},
		},
		{ name: "ping", id: 12, kind: KIND.notify, handler: (c) => (seen.push(c.args[0] ?? null), null) },
	];
	const n = await runNode(join(dir, "node.json"), { methods });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { n, name, seen };
}

type P = Awaited<ReturnType<typeof provider>>;

async function connect(t: T, p: P, client = 5, access?: ReturnType<typeof createAccess>, grant: { rights?: string[]; prefixes?: string[] } = { rights: RIGHTS }): Promise<RpcConn> {
	const tokens = [(await issueToken(root, { holder: createIdentity(seed(client), "classic").peerId, ...grant, expires: EXP })) as TokenBundle];
	const [host, port] = p.n.addresses[0]!.split(":");
	const sc = await connectHello({ host: host!, port: Number(port) }, { profile: "classic", appKey: "test", seed: seed(client), remote: p.n.peerId }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, undefined, { tokens, ...(access ? { access } : {}) });
	t.after(() => closeRpc(c));
	return c;
}

const code = (p: Promise<unknown>) =>
	p.then(
		() => 0,
		(e) => (isCallError(e) ? e.callCode : -1),
	);

test("balancedCall: round robin reaches every provider, load comes from node.load.watch", async (t) => {
	const ps = await Promise.all([provider(t, 21, "a", { hw: { cpu: { cores: 8, score: 200 } } }), provider(t, 22, "b"), provider(t, 23, "c", { load: false })]);
	const conns = await Promise.all(ps.map((p) => connect(t, p)));
	const b = createBalancer({ conns: () => conns });
	t.after(() => closeBalancer(b));
	const got = new Set<Value>();
	for (let i = 0; i < 3; i++) got.add(await balancedCall(b, "work", [], { mode: "roundRobin" }));
	assert.deepEqual([...got].sort(), ["a", "b", "c"]);
	const { ranked } = await balancerCandidates(b, "work");
	assert.equal(ranked.length, 3);
	const byName = (s: number) => ranked.find((r) => toHex(r.candidate.id) === toHex(createIdentity(seed(s), "classic").peerId))!;
	assert.ok(byName(21).candidate.load, "a reports its load");
	assert.equal(byName(21).candidate.hw?.cpu?.score, 200);
	assert.equal(byName(23).candidate.load, undefined, "c has load false");
	// a must the providers cannot meet: nobody fits
	assert.equal(await code(balancedCall(b, "work", [], { needs: { must: { cpu: { cores: 64 } } } })), 503);
	// unknown method: no provider
	assert.equal(await code(balancedCall(b, "nothing")), 503);
	// fixed by key: the same key lands at the same provider
	const k1 = await balancedCall(b, "work", [], { mode: "key", key: "customer-17" });
	for (let i = 0; i < 4; i++) assert.equal(await balancedCall(b, "work", [], { mode: "key", key: "customer-17" }), k1);
});

test("balancedCall: 429 is retried elsewhere and avoided; 500 is not retried and pauses after 3", async (t) => {
	let busy = true;
	const x = await provider(t, 24, "x", { fail: () => (busy ? 429 : 500) });
	const y = await provider(t, 25, "y");
	const conns = [await connect(t, x), await connect(t, y)];
	let now = 0;
	const xId = toHex(x.n.peerId);
	// random 0 draws the provider first in peer-ID order; make that x if possible
	const b = createBalancer({ conns: () => conns, now: () => now, random: () => 0 });
	t.after(() => closeBalancer(b));
	// 429 at x (if chosen) is retried at y
	// onChoose names every chosen provider; the last one answered
	for (let i = 0; i < 3; i++) {
		const chosen: string[] = [];
		assert.equal(await balancedCall(b, "work", [], { mode: "roundRobin", onChoose: (p) => chosen.push(toHex(p)) }), "y");
		assert.equal(chosen.at(-1), toHex(y.n.peerId));
	}
	const c1 = await balancerCandidates(b, "work");
	assert.ok(c1.excluded.some((e) => toHex(e.id) === xId && e.reason === "avoid"), "x avoided after 429");
	now += 6000;
	busy = false;
	// 500 at x: not idempotent, so not retried; three in a row pause x
	let fails = 0;
	for (let i = 0; i < 12 && fails < 3; i++) {
		const r = await balancedCall(b, "work", [], { mode: "roundRobin" }).catch((e) => e);
		if (isCallError(r, 500)) fails++;
		else assert.equal(r, "y");
	}
	assert.equal(fails, 3);
	const c2 = await balancerCandidates(b, "work");
	assert.ok(c2.excluded.some((e) => toHex(e.id) === xId && e.reason === "paused"), "x paused after 3 failures");
	for (let i = 0; i < 3; i++) assert.equal(await balancedCall(b, "work", [], { mode: "roundRobin" }), "y");
	// idempotent: a 500 is retried elsewhere
	now += 31_000;
	assert.equal(await balancedCall(b, "work", [], { idempotent: true, mode: "roundRobin" }), "y");
	assert.equal(await balancedCall(b, "work", [], { idempotent: true, mode: "roundRobin" }), "y");
});

test("a test call that tells nothing (NOTIFY, canceled) leaves the next call to be the test call", async (t) => {
	let broken = true;
	const x = await provider(t, 30, "x", { fail: () => (broken ? 500 : undefined) });
	const conns = [await connect(t, x)];
	let now = 0;
	const b = createBalancer({ conns: () => conns, now: () => now });
	t.after(() => closeBalancer(b));
	for (let i = 0; i < 3; i++) assert.equal(await code(balancedCall(b, "work")), 500);
	assert.equal(await code(balancedCall(b, "work")), 503, "paused");
	now += 31_000;
	broken = false;
	await balancedNotify(b, "ping", ["probe"]);
	const ac = new AbortController();
	await assert.rejects(balancedCall(b, "work", [], { signal: ac.signal, onChoose: () => ac.abort() }), (e) => !isCallError(e, 503));
	assert.equal(await balancedCall(b, "work"), "x");
});

test("only the configured providers, dialed when needed (PLANUNG L17)", async (t) => {
	const a = await provider(t, 26, "a");
	const b2 = await provider(t, 27, "b");
	const ca = await connect(t, a);
	let dialed = 0;
	const b = createBalancer({
		conns: () => [ca],
		providers: [b2.n.peerId],
		only: true,
		dial: async () => {
			dialed++;
			return connect(t, b2, 6);
		},
	});
	t.after(() => closeBalancer(b));
	for (let i = 0; i < 4; i++) assert.equal(await balancedCall(b, "work"), "b");
	assert.equal(dialed, 1, "dialed once and kept");
});

test("streams: source retried before the first item, sink, duplex and notify", async (t) => {
	const x = await provider(t, 28, "x", { fail: () => 429 });
	const y = await provider(t, 29, "y");
	const conns = [await connect(t, x), await connect(t, y)];
	const b = createBalancer({ conns: () => conns });
	t.after(() => closeBalancer(b));
	for (let i = 0; i < 2; i++) {
		const s = balancedSource(b, "count", [], { mode: "roundRobin" });
		const items: Value[] = [];
		for await (const v of s) items.push(v);
		assert.deepEqual(items, ["y0", "y1", "y2"]);
		assert.equal(await s.result, "y");
	}
	const sum = await balancedSink(b, "sum", [], [1, 2, 3]);
	assert.match(String(sum), /^[xy]:6$/);
	const d = balancedDuplex(b, "pipe");
	await d.send("hi");
	await d.close();
	const out: Value[] = [];
	for await (const v of d) out.push(v);
	assert.equal(out.length, 1);
	assert.match(String(out[0]), /^[xy]:hi$/);
	await balancedNotify(b, "ping", ["n1"]);
	for (let i = 0; i < 50 && x.seen.length + y.seen.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
	assert.equal(x.seen.length + y.seen.length, 1);
});

/** Token of a provider (seed `s`) with groups (4e.6, PLANUNG GZ3). */
const zoneToken = async (s: number, groups: string[], r = root) => (await issueToken(r, { holder: createIdentity(seed(s), "classic").peerId, groups, expires: EXP })) as TokenBundle;

test("groups and zones (4e.6): only proven groups count, default and trustGroupsFrom", async (t) => {
	const other = createRoot(seed(8), "classic");
	const ps = await Promise.all([
		provider(t, 31, "ch", { held: [await zoneToken(31, ["zone:ch"])] }),
		provider(t, 32, "eu", { held: [await zoneToken(32, ["zone:eu", "org:klinik-nord"])] }),
		provider(t, 33, "none"),
		provider(t, 34, "foreign", { held: [await zoneToken(34, ["zone:ch"], other)] }),
	]);
	const client = createIdentity(seed(5), "classic").peerId;
	const az = await createAuthorizer({ profile: "classic", node: client, roots: [root.rootId, other.rootId], limits: { timeMs: 1000 } });
	const access = createAccess(az, { mode: "open", trustGroupsFrom: [root.rootId] });
	const conns = await Promise.all(ps.map((p) => connect(t, p, 5, access)));
	const b = createBalancer({ conns: () => conns, watch: false });
	t.after(() => closeBalancer(b));
	// The tokens come with the HELLO; the first call waits for them.
	for (let i = 0; i < 4; i++) assert.equal(await balancedCall(b, "work", [], { needs: { must: { groups: [["zone:ch"]] } } }), "ch");
	const c = await balancerCandidates(b, "work", KIND.call, { needs: { must: { groups: [["zone:ch", "zone:eu"]] } } });
	assert.deepEqual(c.ranked.map((r) => r.candidate.groups).sort(), [["org:klinik-nord", "zone:eu"], ["zone:ch"]]);
	assert.deepEqual(c.excluded.map((x) => x.reason), ["groups", "groups"], "no proof and a root not in trustGroupsFrom");
	// should prefers, the AND form needs both
	assert.equal(await balancedCall(b, "work", [], { needs: { should: { groups: [["zone:eu"]] } } }), "eu");
	assert.equal(await balancedCall(b, "work", [], { needs: { must: { groups: [["org:klinik-nord"], ["zone:eu", "zone:de"]] } } }), "eu");
	// default of the application holds in addition to must (GZ10); nobody: 503 names the groups (GZ9)
	const strict = createBalancer({ conns: () => conns, watch: false, must: { groups: [["zone:eu"]] } });
	t.after(() => closeBalancer(strict));
	assert.equal(await balancedCall(strict, "work"), "eu");
	await assert.rejects(balancedCall(strict, "work", [], { needs: { must: { groups: [["zone:ch"]] } } }), (e: unknown) => isCallError(e) && e.callCode === 503 && /proves the groups zone:ch and zone:eu/.test(e.message));
	// trustGroupsFrom of the balancer narrows down: no root, no groups
	const none = createBalancer({ conns: () => conns, watch: false, trustGroupsFrom: [] });
	t.after(() => closeBalancer(none));
	assert.equal(await code(balancedCall(none, "work", [], { needs: { must: { groups: [["zone:ch"]] } } })), 503);
	// the node's trustGroupsFrom changes at once
	access.trustGroupsFrom = [other.rootId];
	assert.equal(await balancedCall(b, "work", [], { needs: { must: { groups: [["zone:ch"]] } } }), "foreign");
	access.trustGroupsFrom = null;
	assert.match(String(await balancedCall(b, "work", [], { needs: { must: { groups: [["zone:ch"]] } } })), /^(ch|foreign)$/);
	// without access on the connection groups cannot be checked (GZ12)
	const plain = await Promise.all(ps.slice(0, 2).map((p) => connect(t, p, 6)));
	const blind = createBalancer({ conns: () => plain, watch: false });
	t.after(() => closeBalancer(blind));
	assert.equal(await code(balancedCall(blind, "work", [], { needs: { must: { groups: [["zone:ch"]] } } })), 503);
	assert.match(String(await balancedCall(blind, "work")), /^(ch|eu)$/, "without groups in the needs still a choice");
});

test("groups (4e.6): a token put with admin.tokens.put counts on open connections ($present)", async (t) => {
	const p = await provider(t, 35, "late");
	const az = await createAuthorizer({ profile: "classic", node: createIdentity(seed(5), "classic").peerId, roots: [root.rootId], limits: { timeMs: 1000 } });
	const conn = await connect(t, p, 5, createAccess(az, { mode: "open" }));
	const b = createBalancer({ conns: () => [conn], watch: false });
	t.after(() => closeBalancer(b));
	const must = { needs: { must: { groups: [["zone:late"]] } } };
	assert.equal(await code(balancedCall(b, "work", [], must)), 503);
	const admin = await connect(t, p, 6, undefined, { prefixes: ["admin."], rights: ["admin.tokens.put", "admin.status"] });
	await invokeName(admin, "admin.tokens.put", [tokenText(await zoneToken(35, ["zone:late"]))]);
	assert.deepEqual(((await invokeName(admin, "admin.status", [])) as { groups?: Value }).groups, ["zone:late"]);
	const counts = async (group: string) => {
		let got: unknown = 0;
		for (let i = 0; i < 50 && got !== "late"; i++) {
			got = await balancedCall(b, "work", [], { needs: { must: { groups: [[group]] } } }).catch(() => 0);
			if (got !== "late") await new Promise((r) => setTimeout(r, 20));
		}
		assert.equal(got, "late", group);
	};
	await counts("zone:late");
	// with a root ID as well (PLANUNG CI45)
	await invokeName(admin, "admin.tokens.put", [tokenText(await zoneToken(35, ["zone:later"])), root.rootId]);
	await counts("zone:later");
});

test("groups of the own tokens for admin.status (4e.6)", async () => {
	const peer = createIdentity(seed(41), "classic").peerId;
	const az = await createAuthorizer({ profile: "classic", node: peer, roots: [root.rootId] });
	const other = createRoot(seed(9), "classic");
	const held = [await zoneToken(41, ["zone:ch", "org:x"]), await zoneToken(41, ["zone:de"], other), await zoneToken(42, ["zone:it"])];
	assert.deepEqual(heldGroups(az, peer, held, new Date()), ["org:x", "zone:ch"]);
});

test("outcomeOf and needsFor", () => {
	assert.equal(outcomeOf(callError(429)), "429");
	assert.equal(outcomeOf(callError(502)), "conn");
	assert.equal(outcomeOf(callError(504)), "timeout");
	assert.equal(outcomeOf(callError(1001)), "other");
	assert.equal(outcomeOf(new Error("socket")), "conn");
	assert.deepEqual(needsFor({ must: { ram: 1024 }, important: ["ram"] }, { important: ["cpu"] }), { must: { ram: 1024 }, important: ["cpu"] });
	assert.deepEqual(needsFor(undefined), {});
});
