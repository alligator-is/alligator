import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import type { TokenBundle } from "./authorizer.ts";
import { parseLoad } from "./balance.ts";
import type { Value } from "./cbor.ts";
import { createIdentity } from "./identity.ts";
import { createLoadMeter, loadChanged, measureLoad } from "./load.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, invokeName, isCallError, openStreamName, serveRpc, streamCancel, streamRecv, type RpcConn } from "./rpc.ts";
import { runNode } from "./run.ts";
import { bytesSent, connectHello } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const HW = { cpu: { cores: 8, score: 200 }, ram: 32768, net: { up: 10000, down: 50000 } };

async function node(t: T, json: Record<string, unknown>) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-load-"));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	const n = await runNode(join(dir, "node.json"), {
		methods: [
			{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
			{ name: "slow", id: 9, handler: () => new Promise((r) => setTimeout(() => r(null), 400)) },
		],
	});
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

async function dial(t: T, n: Awaited<ReturnType<typeof node>>, client: number, rights: string[]): Promise<RpcConn> {
	const tokens: TokenBundle[] = rights.length ? [(await issueToken(root, { holder: createIdentity(seed(client), "classic").peerId, rights, expires: EXP })) as TokenBundle] : [];
	const [host, port] = n.addresses[0]!.split(":");
	const sc = await connectHello({ host: host!, port: Number(port) }, { profile: "classic", appKey: "test", seed: seed(client), remote: n.peerId }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, undefined, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

const code = (p: Promise<unknown>) =>
	p.then(
		() => 0,
		(e) => (isCallError(e) ? e.callCode : -1),
	);

test("node.load.get and node.load.watch: only with load true, rights as in 13.5 (PLANUNG L10)", async (t) => {
	const n = await node(t, { load: true, hw: HW });
	const app = await dial(t, n, 3, ["echo", "slow"]);
	const v = (await invokeName(app, "node.load.get", [])) as { [k: string]: Value };
	const { load, hw } = parseLoad(v);
	assert.equal(load.max, 64, "max = limits.inboundCalls");
	assert.equal(load.open, 0, "the asking call does not count (BA7)");
	assert.deepEqual(hw, HW, "hw from node.json");
	assert.ok(load.ram === undefined || load.ram % 64 === 0, "RAM rounded down to 64 MB");
	assert.ok(load.net !== undefined && load.net % 1000 === 0 && load.net <= 10000, "net in steps of 10 % of hw.net.up");
	assert.equal(load.gpu, undefined, "GPU is not measured");

	// only admin rights: not enough
	const adminOnly = await dial(t, n, 4, ["admin.status"]);
	assert.equal(await code(invokeName(adminOnly, "node.load.get", [])), 403);
	// own right for node.load.get only
	const loadOnly = await dial(t, n, 5, ["node.load.get"]);
	assert.equal(await code(invokeName(loadOnly, "node.load.get", [])), 0);
	assert.equal(await code(invokeName(loadOnly, "echo", ["x"])), 403);

	// node.load.watch: first item with hw, a second one on the same connection: 429
	const s = await openStreamName(app, "node.load.watch", []);
	const first = await streamRecv(s);
	assert.ok(!first.done && "hw" in (first.value as object), "first item with hw");
	assert.equal(parseLoad(first.value as { [k: string]: Value }).load.open, 0, "the watch does not count (BA7)");
	const during = parseLoad((await invokeName(loadOnly, "node.load.get", [])) as { [k: string]: Value });
	assert.equal(during.load.open, 0, "nor the watch of another connection");
	const slow = invokeName(app, "slow", []);
	let busy = 0;
	for (let i = 0; i < 30 && busy === 0; i++) {
		busy = parseLoad((await invokeName(loadOnly, "node.load.get", [])) as { [k: string]: Value }).load.open;
		if (busy === 0) await new Promise((r) => setTimeout(r, 10));
	}
	assert.equal(busy, 1, "a running call of the application counts");
	await slow;
	const s2 = await openStreamName(app, "node.load.watch", []);
	const r2 = await streamRecv(s2).then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));
	assert.equal(r2, 429);
	streamCancel(s);
	// another connection may watch
	const s3 = await openStreamName(loadOnly, "node.load.watch", []).catch((e) => e);
	const r3 = await streamRecv(s3).then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));
	assert.equal(r3, 403, "node.load.watch needs its own right or an application method");
});

test("without load true node.load.* is missing (404)", async (t) => {
	const n = await node(t, {});
	const c = await dial(t, n, 3, ["echo"]);
	assert.equal(await code(invokeName(c, "node.load.get", [])), 404);
});

test("own methods must not start with admin. or node. (SPEC 7.1)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-load-"));
	try {
		writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", mdns: false, local: false }));
		for (const name of ["node.load.get", "node.x", "admin.x"]) await assert.rejects(runNode(join(dir, "node.json"), { methods: [{ name, id: 8, handler: () => null }] }), /belongs to the node/);
		const n = await runNode(join(dir, "node.json"), { methods: [{ name: "load", id: 8, handler: () => null }, { name: "load.x", id: 9, handler: () => null }] });
		await n.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("measureLoad: net from hw.net.up minus what was sent, rounded (PLANUNG L12)", () => {
	let now = 1_000_000;
	const m = createLoadMeter({ hw: { net: { up: 1000, down: 1000 } }, max: 8, open: () => 3, now: () => now });
	m.base.sent = bytesSent() - 300 * 1024; // 300 KB within the last second
	now += 1000;
	const l = measureLoad(m);
	assert.equal(l.net, 700);
	assert.equal(l.open, 3);
	assert.equal(l.max, 8);
	assert.equal(m.base.at, now, "new base after 1 s");
	const m2 = createLoadMeter({ max: 8, open: () => 0 });
	assert.equal(measureLoad(m2).net, undefined, "without hw.net no net");
});

test("loadChanged (PLANUNG L13)", () => {
	const base = { cpu: 50, ram: 1000, net: 500, open: 0, max: 64 };
	assert.equal(loadChanged(base, { ...base }), false);
	assert.equal(loadChanged(base, { ...base, cpu: 60 }), true, "10 points");
	assert.equal(loadChanged(base, { ...base, cpu: 59 }), false);
	assert.equal(loadChanged(base, { ...base, ram: 1100 }), true, "10 %");
	assert.equal(loadChanged(base, { ...base, ram: 1099 }), false);
	assert.equal(loadChanged(base, { ...base, open: 7 }), true, "10 % of max");
	assert.equal(loadChanged(base, { ...base, open: 6 }), false);
	assert.equal(loadChanged(base, { ...base, max: 65 }), true);
	const { cpu: _, ...noCpu } = base;
	assert.equal(loadChanged(base, noCpu), true, "a value disappears");
});
