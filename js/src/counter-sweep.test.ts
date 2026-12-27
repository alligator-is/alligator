// Counters per IP address do not stay until the restart (SPEC 13.3, PLANUNG PV19, PV24): what limits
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
import { createDhtGuard, dhtAdmit, dhtAdmitStore, dhtGuardSweep } from "./dht-guard.ts";
import { closeDht, DHT_SWEEP_MS, startDht } from "./dht-service.ts";
import { createDialLimits, sweepDialLimits, takeDialIp } from "./dial-limits.ts";
import { createGuestBook, GUEST_LIMITS, guestAttempt, guestEnter, openRelayed, sweepGuests } from "./guests.ts";
import { createIdentity } from "./identity.ts";
import { createInviteHook, INVITE_LIMITS, INVITE_REFUSED, INVITE_TOO_MANY, sweepInviteBrake } from "./invites.ts";
import { admitConn, admitKeyFetch, COUNTER_SWEEP_MS, createGate, DEFAULT_LIMITS, serveNode, sweepGate } from "./limits.ts";
import { netKey } from "./mdns.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { createDialbacks, sweepDialbacks } from "./nat.ts";
import { nodeFromConfig } from "./node.ts";
import { createPunch, PUNCH_SYNC_WINDOW_MS, type PunchCtx, sweepPunch } from "./punch.ts";
import { closeRpc, createService, invokeName, isCallError, serveRpc, streamRecv } from "./rpc.ts";
import { nodeConnect, runNode } from "./run.ts";
import { connectHello } from "./transport.ts";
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
	assert.deepEqual([...b.shares.keys()], [], "a wrong code uses up no share");
	for (const [k, ago] of [["", 0], ["relay:r1", 60_000], ["relay:r2", 59_000]] as const) b.shares.set(k, { running: 0, minute: { start: now - ago, n: 1 } });
	sweepInviteBrake(b, now);
	assert.deepEqual([...b.shares.keys()], ["", "relay:r2"], "a share counts one minute");
	now += INVITE_LIMITS.windowMs / 2;
	b.shares.get("relay:r2")!.running = 1;
	sweepInviteBrake(b, now);
	assert.deepEqual([...b.fails.keys()], [NEW, "relay:r2"]);
	assert.deepEqual([...b.shares.keys()], ["relay:r2"], "a running redemption keeps its share");
	assert.equal(await wrong(NEW), INVITE_TOO_MANY, "still braked");
	assert.equal(await wrong(OLD), INVITE_REFUSED);
});

test("attempts of guests at a relay", () => {
	const b = createGuestBook({ perMinute: 1 });
	assert.ok(guestAttempt(b, OLD, 1_000_000));
	assert.ok(guestAttempt(b, NEW, 1_030_000));
	assert.ok(guestEnter(b, NEW, "target"));
	sweepGuests(b, 1_059_999);
	assert.deepEqual([...b.minute.n.keys()], [OLD, NEW], "the minute still runs");
	assert.equal(guestAttempt(b, OLD, 1_059_999), false, "still limited");
	sweepGuests(b, 1_060_000);
	assert.equal(b.minute.n.size, 0);
	assert.deepEqual([b.total, b.open.size], [1, 2], "open connections still count");
	assert.ok(guestAttempt(b, OLD, 1_060_000));
});

test("requests to the DHT and its store", () => {
	const g = createDhtGuard({ requestsPerIp: 1, storesPerIp: 1 });
	const ask = (ip: string, clockMs: number) => dhtAdmit(g, ip, ip, `${ip} ${clockMs}`, 1000, 1000, clockMs);
	assert.equal(ask(OLD, 100_000), "ok");
	assert.ok(dhtAdmitStore(g, OLD, 100_000));
	dhtGuardSweep(g, 100_999);
	assert.deepEqual([...g.requests.counts.keys()], [OLD], "the second still runs");
	assert.equal(ask(OLD, 100_999), "rate", "still limited");
	dhtGuardSweep(g, 101_000);
	assert.deepEqual([g.requests.counts.size, [...g.stores.counts.keys()]], [0, [OLD]]);
	assert.equal(dhtAdmitStore(g, OLD, 159_999), false, "still limited");
	dhtGuardSweep(g, 160_000);
	assert.equal(g.stores.counts.size, 0);
	assert.ok(dhtAdmitStore(g, OLD, 160_000));
});

test("dialbacks per caller", () => {
	const d = createDialbacks();
	d.running = 1;
	d.last.set("old", [{ target: `${OLD} 1`, at: 0 }]);
	d.last.set("both", [{ target: `${OLD} 1`, at: 0 }, { target: `${OLD} 2`, at: 30_000 }]);
	sweepDialbacks(d, 59_999);
	assert.deepEqual([...d.last.keys()], ["old", "both"]);
	sweepDialbacks(d, 60_000);
	assert.deepEqual([...d.last], [["both", [{ target: `${OLD} 2`, at: 30_000 }]]]);
	assert.equal(d.running, 1, "a running one still counts");
});

test("calls of node.nat.punch per caller, and candidates without node.nat.sync", () => {
	const p = createPunch({} as Parameters<typeof createPunch>[0]);
	const wish = (at: number) => ({ targets: [{ host: OLD, port: 1 }], at }) as unknown as PunchCtx["pending"] extends Map<string, infer V> ? V : never;
	p.calls.set("old", [0]);
	p.calls.set("both", [0, 30_000]);
	p.pending.set("old", wish(60_000 - PUNCH_SYNC_WINDOW_MS));
	p.pending.set("new", wish(60_001 - PUNCH_SYNC_WINDOW_MS));
	sweepPunch(p, 60_000);
	assert.deepEqual([...p.calls], [["both", [30_000]]]);
	assert.deepEqual([...p.pending.keys()], ["new"]);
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

test("the DHT sweeps its counters until it closes", async (t) => {
	const started = t.mock.method(globalThis, "setInterval");
	const stopped = t.mock.method(globalThis, "clearInterval");
	let clock = 10_000;
	const s = await startDht({ identity: createIdentity(seed(1), "classic"), kNet: netKey("test"), ips: ["127.0.0.1"], port: 0, server: () => true, tcpPort: 4100, scope: "public", perSubnet: 2, clock: () => clock });
	t.after(() => closeDht(s));
	const timer = started.mock.calls.find((c) => c.arguments[1] === DHT_SWEEP_MS)!;
	assert.ok(dhtAdmitStore(s.guard, OLD, clock));
	(timer.arguments[0] as () => void)();
	assert.equal(s.guard.stores.counts.size, 1);
	clock += 60_000;
	(timer.arguments[0] as () => void)();
	assert.equal(s.guard.stores.counts.size, 0);
	await closeDht(s);
	assert.ok(stopped.mock.calls.some((x) => x.arguments[0] === timer.result), "the timer has ended");
});

test("a running node sweeps what guests and callers of node.nat.dialback left", async (t) => {
	const started = t.mock.method(globalThis, "setInterval");
	const n = await runNode(nodeDir(t, { mode: "open", relay: { serve: true, guests: true } }));
	t.after(() => n.close());
	const timers = started.mock.calls.filter((c) => c.arguments[1] === COUNTER_SWEEP_MS);
	const at = { host: "127.0.0.1", port: Number(n.addresses[0]!.split(":")[1]) };
	const c = serveRpc(await connectHello(at, { profile: "classic", appKey: "test", seed: seed(3), remote: n.peerId }, { features: 0n, tokenRefs: [] }), undefined, {});
	t.after(() => closeRpc(c));
	// one more address than the node itself: nobody listens at the port of a closed listener
	const closed = serveNode(createService([]), { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(3) } } });
	await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
	const own = parseMultiaddr(`/ip4/127.0.0.1/tcp/${(closed.address() as AddressInfo).port}`);
	await new Promise((r) => closed.close(r));
	assert.equal(await invokeName(c, "node.nat.dialback", [own]), false);
	const guest = () => openRelayed(c, peer(9)).then((s) => streamRecv(s)).then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));
	for (let i = 0; i < GUEST_LIMITS.perMinute; i++) assert.equal(await guest(), 503);
	assert.equal(await guest(), 429);
	// what the timers remove: callers of dialback by peer ID, guests all at once
	const gone: unknown[] = [];
	const { delete: del, clear } = Map.prototype;
	t.mock.method(Map.prototype, "delete", function (this: Map<unknown, unknown>, k: unknown) {
		gone.push(k);
		return del.call(this, k);
	});
	t.mock.method(Map.prototype, "clear", function (this: Map<unknown, unknown>) {
		gone.push(...this.keys());
		clear.call(this);
	});
	const sweep = () => {
		gone.length = 0;
		for (const x of timers) (x.arguments[0] as () => void)();
		return [Buffer.from(peer(3)).toString("hex"), "127.0.0.1"].map((k) => gone.includes(k));
	};
	sweep(); // the counter of the handshakes also has the address, and only for 1 s
	assert.deepEqual(sweep(), [false, false], "both still count");
	const real = Date.now;
	t.mock.method(Date, "now", () => real() + 60_000);
	assert.deepEqual(sweep(), [true, true]);
	assert.deepEqual(sweep(), [false, false]);
});
