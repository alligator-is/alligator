import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import type { TokenBundle } from "./authorizer.ts";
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
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { callError, closeRpc, isCallError, serveRpc, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { runNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const RIGHTS = ["work", "count", "sum", "pipe", "ping"];

/** A provider named `name`: `work` answers its name, or what `fail` says. */
async function provider(t: T, s: number, name: string, opts: { fail?: () => number | undefined; load?: boolean; hw?: unknown; idempotent?: boolean } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-dist-"));
	writeFileSync(join(dir, "node.seed"), toHex(seed(s)) + "\n");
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

async function connect(t: T, p: P, client = 5): Promise<RpcConn> {
	const tokens = [(await issueToken(root, { holder: createIdentity(seed(client), "classic").peerId, rights: RIGHTS, expires: EXP })) as TokenBundle];
	const [host, port] = p.n.addresses[0]!.split(":");
	const sc = await connectHello({ host: host!, port: Number(port) }, { profile: "classic", appKey: "test", seed: seed(client), remote: p.n.peerId }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, undefined, { tokens });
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
	const k1 = await balancedCall(b, "work", [], { mode: "key", key: "kunde-17" });
	for (let i = 0; i < 4; i++) assert.equal(await balancedCall(b, "work", [], { mode: "key", key: "kunde-17" }), k1);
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

test("outcomeOf and needsFor", () => {
	assert.equal(outcomeOf(callError(429)), "429");
	assert.equal(outcomeOf(callError(502)), "conn");
	assert.equal(outcomeOf(callError(504)), "timeout");
	assert.equal(outcomeOf(callError(1001)), "other");
	assert.equal(outcomeOf(new Error("socket")), "conn");
	assert.deepEqual(needsFor({ must: { ram: 1024 }, important: ["ram"] }, { important: ["cpu"] }), { must: { ram: 1024 }, important: ["cpu"] });
	assert.deepEqual(needsFor(undefined), {});
});
