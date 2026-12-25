// Ending a node: limits.closeWaitS (SPEC 6.6, 11.4, PLANUNG KP3).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import { openHold } from "./hold.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { CODE, isCallError, type ServiceMethod } from "./rpc.ts";
import { nodeCall, nodeConnect, nodeConns, runNode, type RunningNode } from "./run.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;
const echo: ServiceMethod = { name: "echo", id: 8, handler: (c) => c.args[0] ?? null };
const addrs = (n: RunningNode) => [parseMultiaddr(`/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":")[1]}`)];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function node(t: T, own: number, closeWaitS: number, method = echo): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-close-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	saveHeld(heldDir(join(dir, "node.json")), (await issueToken(root, { holder: peerOf(own), rights: ["echo", "slow", "chain"], expires: EXP })) as TokenBundle);
	const limits = { datalogTimeMs: 1000, closeWaitS };
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits }));
	const n = await runNode(join(dir, "node.json"), { methods: [method] });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

test("closing waits for a running call, and its handler may still dial another node", async (t) => {
	const c = await node(t, 4, 2);
	const b = await node(t, 3, 2);
	let begun = () => {};
	const started = new Promise<void>((r) => (begun = r));
	const a: RunningNode = await node(t, 2, 20, {
		name: "chain",
		id: 8,
		handler: async () => {
			begun();
			await sleep(3000); // longer than the default of 2 s
			// the node already ends, and it has no connection to c yet
			return nodeCall(a, c.peerId, "echo", ["done"], { addrs: addrs(c) });
		},
	});
	const got = nodeCall(b, a.peerId, "chain", [], { addrs: addrs(a) });
	await started;
	const start = performance.now();
	const closed = a.close();
	assert.equal(await got, "done");
	await closed;
	const took = performance.now() - start;
	assert.ok(took > 2500 && took < 8000, `closed after ${took} ms, not when the call was done`);
	await assert.rejects(nodeConnect(b, a.peerId, { addrs: addrs(a), timeoutMs: 1000 }), "the ended node still accepts connections");
});

test("a call that takes longer than closeWaitS is cut off", async (t) => {
	let begun = () => {};
	const started = new Promise<void>((r) => (begun = r));
	const a = await node(t, 2, 1, { name: "slow", id: 8, handler: (_c, signal) => new Promise((_, reject) => (begun(), signal.addEventListener("abort", () => reject(new Error("aborted"))))) });
	const b = await node(t, 3, 2);
	const got = nodeCall(b, a.peerId, "slow", [], { addrs: addrs(a) }).catch((e: unknown) => e);
	await started;
	const start = performance.now();
	await a.close();
	const took = performance.now() - start;
	assert.ok(took > 900 && took < 6000, `closed after ${took} ms instead of about 1 s`);
	const e = await got;
	assert.ok(isCallError(e, CODE.connectionLost), String(e));
});

test("without calls of the application closing is quick, also with a long closeWaitS", async (t) => {
	const a = await node(t, 2, 3600);
	const b = await node(t, 3, 2);
	const h = openHold(await nodeConnect(b, a.peerId, { addrs: addrs(a) })); // a call of the node itself
	for (const end = Date.now() + 5000; !nodeConns(a, b.peerId).some((c) => [...c.in.values()].some((e) => e.quiet)); await sleep(10)) assert.ok(Date.now() < end, "held");
	const start = performance.now();
	await a.close();
	assert.ok(performance.now() - start < 4000);
	assert.equal(await h.done, "ended");
});
