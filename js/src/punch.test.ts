// Hole punching in TS (step 4b.6b, PLANUNG P1–P9, X1–X7). On loopback a simultaneous
// open is refused at once (RST), so the direct connection here comes over the listening
// addresses; the real NAT case runs in the Docker environment (interop/docker-nat.ts).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import { createIdentity } from "./identity.ts";
import { COUNTER_SWEEP_MS } from "./limits.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { PUNCH_SYNC_WINDOW_MS, punchCandidates, punchTargets } from "./punch.ts";
import { isRelayed } from "./relay.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, invokeName, isCallError, type RpcConn } from "./rpc.ts";
import { nodeDial, nodeHolePunch, runNode } from "./run.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const token = async (client: number, rights: string[]): Promise<TokenBundle> => (await issueToken(root, { holder: createIdentity(seed(client), "classic").peerId, rights, expires: EXP })) as TokenBundle;

async function node(t: T, json: Record<string, unknown>, own: number, held: TokenBundle[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-punch-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	for (const b of held) saveHeld(heldDir(join(dir, "node.json")), b);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	const n = await runNode(join(dir, "node.json"), { methods: [
		{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
		{ name: "slow", id: 9, handler: () => new Promise((res) => setTimeout(() => res("done"), 1_000)) },
	] });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

/** R serves the relay, B (seed 41) is reachable through it, A (seed 42) dials B over R. */
async function overRelay(t: T): Promise<{ a: Awaited<ReturnType<typeof node>>; relayed: RpcConn }> {
	const r = await node(t, { relay: { serve: true } }, 40);
	const relayAddr = `/ip4/127.0.0.1/tcp/${r.addresses[0]!.split(":")[1]}/alg-relay/${r.peer}`;
	const b = await node(t, { relay: { use: [relayAddr] } }, 41, [await token(41, ["node.relay.reserve", "node.relay.accept"])]);
	// hole punching by hand here (nodeHolePunch), not by the manager (VM7)
	const a = await node(t, { connect: { punch: false } }, 42, [await token(42, ["node.relay.connect", "echo", "slow"])]);
	let relayed: RpcConn | undefined;
	for (let i = 0; i < 100 && !relayed; i++) relayed = await nodeDial(a, b.peerId, [parseMultiaddr(relayAddr)]).catch(() => new Promise<undefined>((res) => setTimeout(() => res(undefined), 50)));
	assert.ok(relayed, "over the relay");
	t.after(() => closeRpc(relayed));
	return { a, relayed };
}

test("hole punching from TS: direct connection, the relayed one closes (12.4, X1–X6)", async (t) => {
	const { a, relayed } = await overRelay(t);
	assert.ok(isRelayed(relayed.sc.socket));
	assert.equal(await invokeName(relayed, "echo", ["r"]), "r");
	// a call that runs over the relay meanwhile still gets its answer (12.4; finding of 4c.9)
	const slow = invokeName(relayed, "slow", []);
	slow.catch(() => {});
	const direct = await nodeHolePunch(a, relayed);
	t.after(() => closeRpc(direct));
	assert.ok(!isRelayed(direct.sc.socket), "direct");
	assert.ok(direct.sc.initiator, "A is the Noise initiator (P6)");
	assert.equal(await invokeName(direct, "echo", ["d"]), "d");
	assert.equal(await slow, "done");
	await relayed.done; // closed gracefully (P8)
});

test("a running node forgets the calls of node.nat.punch after a minute (13.3)", async (t) => {
	const started = t.mock.method(globalThis, "setInterval");
	const { a, relayed } = await overRelay(t);
	const caller = Buffer.from(a.peerId).toString("hex");
	const timers = started.mock.calls.filter((c) => c.arguments[1] === COUNTER_SWEEP_MS);
	await invokeName(relayed, "node.nat.punch", [[parseMultiaddr("/ip4/127.0.0.1/tcp/1")]]);
	const gone: unknown[] = [];
	const { delete: del } = Map.prototype;
	t.mock.method(Map.prototype, "delete", function (this: Map<unknown, unknown>, k: unknown) {
		if (k === caller) gone.push(Array.isArray(this.get(k)) ? "calls" : "candidates");
		return del.call(this, k);
	});
	const sweep = (after: number) => {
		gone.length = 0;
		const now = t.mock.method(Date, "now", () => real + after);
		for (const x of timers) (x.arguments[0] as () => void)();
		now.mock.restore();
		return gone;
	};
	const real = Date.now();
	assert.deepEqual(sweep(0), [], "both still count");
	assert.deepEqual(sweep(PUNCH_SYNC_WINDOW_MS), ["candidates"]);
	assert.deepEqual(sweep(60_000), ["calls"]);
	assert.deepEqual(sweep(60_000), []);
});

test("node.nat.punch only over a relay, with a wrong argument 400 (P1, P3)", async (t) => {
	const b = await node(t, {}, 43);
	const a = await node(t, {}, 44, [await token(44, ["echo"])]);
	const [host, port] = b.addresses[0]!.split(":");
	const c = await nodeDial(a, b.peerId, [parseMultiaddr(`/ip4/${host}/tcp/${port}`)]);
	t.after(() => closeRpc(c));
	const code = (p: Promise<unknown>) => p.then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));
	assert.equal(await code(invokeName(c, "node.nat.punch", [[parseMultiaddr("/ip4/127.0.0.1/tcp/1")]])), 403);
	await assert.rejects(nodeHolePunch(a, c), "not over a relay");
});

test("candidates and targets (P3, X3)", () => {
	const listen = [{ host: "0.0.0.0", port: 4100 }];
	const own = punchCandidates(listen, ["203.0.113.1"], 5000, [{ host: "203.0.113.1", port: 5001 }]);
	assert.ok(own.length >= 2 && own.length <= 8);
	const t = punchTargets(own, listen)!;
	assert.deepEqual(t[0], { host: "203.0.113.1", port: 5001 }, "the public address of X first");
	assert.deepEqual(t[1], { host: "203.0.113.1", port: 5000 }, "then the observed IP with X");
	assert.ok(!t.some((x) => x.host === "127.0.0.1"), "no loopback when not listening only on loopback");
	assert.equal(punchTargets([], listen), undefined);
	assert.equal(punchTargets(Array(9).fill(own[0]), listen), undefined);
	assert.equal(punchTargets([parseMultiaddr("/dns4/x.example/tcp/1")], listen), undefined);
	assert.equal(punchTargets([own[0], parseMultiaddr("/ip4/203.0.113.1/udp/1/quic-v1")], listen), undefined, "no QUIC in TypeScript");
	assert.deepEqual(punchTargets([parseMultiaddr("/ip4/169.254.1.1/tcp/1"), parseMultiaddr("/ip4/224.0.0.1/tcp/1")], listen), []);
});
