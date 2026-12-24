// Counters per IP address do not stay until the restart (SPEC 14.3, PLANUNG PV19): what limits
// nothing any more goes, whoever is limited stays limited, and the timer ends with the node.
// The same cases in go/counter_sweep_test.go and in the modules of the Rust library.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadNodeConfig } from "./config.ts";
import { createDialLimits, sweepDialLimits, takeDialIp } from "./dial-limits.ts";
import { createIdentity } from "./identity.ts";
import { createInviteHook, INVITE_LIMITS, INVITE_REFUSED, INVITE_TOO_MANY, sweepInviteBrake } from "./invites.ts";
import { admitConn, admitKeyFetch, COUNTER_SWEEP_MS, createGate, DEFAULT_LIMITS, serveNode, sweepGate } from "./limits.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { nodeFromConfig } from "./node.ts";
import { createService, isCallError } from "./rpc.ts";
import { nodeConnect, runNode } from "./run.ts";
import { serveWs } from "./websocket.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const peer = (b: number) => createIdentity(seed(b), "classic").peerId;
const [OLD, NEW] = ["192.0.2.1", "192.0.2.2"];

function nodeDir(t: T, json: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-sweep-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "01".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [], limits: { datalogTimeMs: 1000 }, ...json }));
	return join(dir, "node.json");
}

test("handshakes per second and fetches of the static key", () => {
	const g = createGate({ ...DEFAULT_LIMITS, handshakeRate: 1, keyFetchesPerIp: 1 });
	let now = 1_000_000;
	g.now = () => now;
	assert.ok(admitConn(g, OLD));
	now += 500;
	assert.ok(admitConn(g, NEW));
	now += 500;
	sweepGate(g);
	assert.deepEqual([...g.rate.keys()], [NEW]);
	assert.equal(admitConn(g, NEW), undefined, "still limited");
	assert.ok(admitConn(g, OLD));

	assert.ok(admitKeyFetch(g, OLD));
	now += 30_000;
	assert.ok(admitKeyFetch(g, NEW));
	now += 30_000;
	sweepGate(g);
	assert.deepEqual([...g.keyFetches.keys()], [NEW]);
	assert.equal(admitKeyFetch(g, NEW), false, "still limited");
	now += 30_000;
	sweepGate(g);
	assert.deepEqual([g.rate.size, g.keyFetches.size], [0, 0]);
	assert.equal(g.perIp.get(OLD), 2, "open connections still count");
});

test("own attempts per target IP", () => {
	let now = 1_000_000;
	const d = createDialLimits(8, 1, () => now);
	const [old, recent] = [OLD, NEW].map((ip) => parseMultiaddr(`/ip4/${ip}/tcp/1`)) as [Uint8Array, Uint8Array];
	assert.ok(takeDialIp(d, old));
	now += 30_000;
	assert.ok(takeDialIp(d, recent));
	now += 30_000;
	sweepDialLimits(d);
	assert.deepEqual([...d.perIp.keys()], [NEW]);
	assert.equal(takeDialIp(d, recent), false, "still limited");
	assert.ok(takeDialIp(d, old));
});

test("wrong codes of invitations", async (t) => {
	const n = await nodeFromConfig(await loadNodeConfig(nodeDir(t, { invite: { groups: ["chat"] } })));
	let now = Date.now();
	const hook = createInviteHook(n, { now: () => now });
	const wrong = async (from: string) => {
		try {
			await hook({ peer: peer(3), from, args: [new Uint8Array(randomBytes(16))], signal: new AbortController().signal });
		} catch (e) {
			return isCallError(e) ? e.callMessage : String(e);
		}
		return "ok";
	};
	const b = n.inviteBrake;
	assert.equal(await wrong(OLD), INVITE_REFUSED);
	assert.equal(await wrong("relay:r1"), INVITE_REFUSED);
	now += INVITE_LIMITS.windowMs / 2;
	for (let i = 0; i < INVITE_LIMITS.failures; i++) assert.equal(await wrong(NEW), INVITE_REFUSED);
	assert.equal(await wrong("relay:r2"), INVITE_REFUSED);
	sweepInviteBrake(b, now);
	assert.deepEqual([...b.fails.keys()], [OLD, "relay:r1", NEW, "relay:r2"], "the window still runs");
	assert.deepEqual([...b.shares.keys()].sort(), ["", "relay:r2"], "a share counts one minute");
	now += INVITE_LIMITS.windowMs / 2;
	b.shares.get("relay:r2")!.running = 1;
	sweepInviteBrake(b, now);
	assert.deepEqual([...b.fails.keys()], [NEW, "relay:r2"]);
	assert.deepEqual([...b.shares.keys()], ["relay:r2"], "a running redemption keeps its share");
	assert.equal(await wrong(NEW), INVITE_TOO_MANY, "still braked");
	assert.equal(await wrong(OLD), INVITE_REFUSED);
});

test("a listener sweeps once a minute until it closes", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	for (const serve of [serveNode, serveWs]) {
		const gate = createGate();
		let now = 1_000_000;
		gate.now = () => now;
		const server = serve(createService([]), { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(1) } }, gate });
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		assert.ok(admitConn(gate, OLD));
		now += COUNTER_SWEEP_MS;
		t.mock.timers.tick(COUNTER_SWEEP_MS - 1);
		assert.equal(gate.rate.size, 1);
		t.mock.timers.tick(1);
		assert.equal(gate.rate.size, 0);
		await new Promise((r) => server.close(r));
		assert.ok(admitConn(gate, OLD));
		now += COUNTER_SWEEP_MS;
		t.mock.timers.tick(COUNTER_SWEEP_MS);
		assert.equal(gate.rate.size, 1, "the timer has ended");
	}
});

test("a running node sweeps its own attempts until it closes", async (t) => {
	const started = t.mock.method(globalThis, "setInterval");
	const stopped = t.mock.method(globalThis, "clearInterval");
	let now = Date.now();
	const n = await runNode(nodeDir(t, { connect: { lookup: false } }), { now: () => now, dialLoopback: true });
	t.after(() => n.close());
	const closed = serveNode(createService([]), { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) } } });
	await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
	const { port } = closed.address() as AddressInfo;
	const timers = started.mock.calls.filter((c) => c.arguments[1] === COUNTER_SWEEP_MS);
	await new Promise((r) => closed.close(r));
	await assert.rejects(nodeConnect(n, peer(2), { addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`)] }));
	const removed = t.mock.method(Map.prototype, "delete");
	const sweep = () => {
		removed.mock.resetCalls();
		for (const c of timers) (c.arguments[0] as () => void)();
		return removed.mock.calls.filter((c) => c.arguments[0] === "127.0.0.1").length;
	};
	assert.equal(sweep(), 0, "the attempt still counts");
	now += 60_000;
	assert.equal(sweep(), 1);
	assert.equal(sweep(), 0);
	removed.mock.restore();
	await n.close();
	for (const c of timers) assert.ok(stopped.mock.calls.some((x) => x.arguments[0] === c.result), "the timer has ended");
});
