// What one peer, one holder and one relay may take at most (SPEC 9.2, 12.3, PLANUNG RL2 to RL7). The same cases in
// go/relay_limits_test.go and rust/tests/relay_limits.rs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Value } from "./cbor.ts";
import { createGuestBook, guestAttempt, guestEnter, RELAY_PEER_LIMITS } from "./guests.ts";
import { createIdentity, peerIdText } from "./identity.ts";
import { admitConn, createGate, DEFAULT_LIMITS, releaseConn, serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import { seenIps } from "./punch.ts";
import { RELAY_ACCEPT_RATE, RELAY_ACCEPTS, RELAY_IDS, RELAY_RATE, RELAY_TAKE_MS, RELAY_WISHES, relayConnect, relayListen, relayMethods } from "./relay.ts";
import { closeRpc, createService, invokeName, isCallError, openStreamName, serveRpc, streamRecv, type Call, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { runNode } from "./run.ts";
import { connectHello } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const peer = (b: number) => createIdentity(seed(b), "classic").peerId;
const hs = (own: number) => ({ profile: "classic" as const, appKey: "test", seed: seed(own) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fail = (e: unknown) => (isCallError(e) ? `${e.callCode} ${e.callMessage ?? ""}`.trim() : String(e));
const echo: ServiceMethod = { name: "echo", id: 8, handler: (c) => c.args[0] ?? null };
/** Lets everything run that needs no time. */
const turns = async () => {
	for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
};

/** A node with these methods; gives its port. */
async function serve(t: TestContext, own: number, methods: ServiceMethod[]): Promise<number> {
	const server = serveNode(createService(methods), { accept: { handshake: hs(own), failureDelayMs: 0 } });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	return (server.address() as AddressInfo).port;
}

async function dial(t: TestContext, port: number, to: number, own: number): Promise<RpcConn> {
	const c = serveRpc(await connectHello({ host: "127.0.0.1", port }, { ...hs(own), remote: peer(to) }, { features: 0n, tokenRefs: [] }), undefined, {});
	t.after(() => closeRpc(c));
	return c;
}

/** The target (seed 31) serves echo and holds a reservation at the relay (seed 20); `handshakes`: its places for them, `timeoutMs`: their time. */
async function target(t: TestContext, port: number, handshakes = DEFAULT_LIMITS.handshakes, timeoutMs = 10_000): Promise<RpcConn> {
	const c = await dial(t, port, 20, 31);
	const server = serveNode(createService([echo]), { accept: { handshake: hs(31), failureDelayMs: 0, timeoutMs }, limits: { ...DEFAULT_LIMITS, handshakes } });
	const ac = new AbortController();
	t.after(() => (ac.abort(), void server.close()));
	await new Promise<void>((reserved) => void relayListen(c, server, ac.signal, reserved).catch(() => {}));
	return c;
}

test("places for peers with the right: per peer, per target of it, per target and in all (RL3)", () => {
	const b = createGuestBook(RELAY_PEER_LIMITS);
	const fill = (from: string, to: string) => {
		const leave = [];
		for (let l = guestEnter(b, from, to); l; l = guestEnter(b, from, to)) leave.push(l);
		return leave;
	};
	const pair = fill("a", "x");
	assert.equal(pair.length, 4, "one peer to one target");
	for (const f of pair) f();
	assert.deepEqual([b.total, b.open.size], [0, 0]);
	let n = 0;
	for (let i = 0; i < 20; i++) n += fill("a", `x${i}`).length;
	assert.equal(n, 32, "one peer");
	n = 0;
	for (let i = 0; i < 20; i++) n += fill(`b${i}`, "y").length;
	assert.equal(n, 48, "one target");
	for (let i = 0; i < 100; i++) fill(`c${i}`, `z${i}`);
	assert.equal(b.total, 256, "the relay");
	n = 0;
	while (guestAttempt(b, "a", 1000)) n++;
	assert.equal(n, 120, "attempts in a minute");
	assert.ok(guestAttempt(b, "b", 1000));
});

test("one peer with silent connections keeps nobody else out (RL3)", async (t) => {
	const port = await serve(t, 20, relayMethods());
	await target(t, port);
	const attacker = await dial(t, port, 20, 32);
	const held = await Promise.all(Array.from({ length: 40 }, () => openStreamName(attacker, "node.relay.connect", [peer(31)])));
	const ends = held.map((s) => streamRecv(s).then(() => "item", fail));
	const refused = await Promise.all(ends.slice(4));
	assert.deepEqual(new Set(refused), new Set(["429 relayed connections"]));
	const honest = await dial(t, port, 20, 33);
	const from = Date.now();
	const inner = serveRpc(await relayConnect(honest, { ...hs(33), remote: peer(31) }, { features: 0n, tokenRefs: [] }), undefined, {});
	t.after(() => closeRpc(inner));
	assert.equal(await invokeName(inner, "echo", ["hi"]), "hi");
	assert.ok(Date.now() - from < 5000);
});

test("what the target gives up ends at the relay too, whatever the caller does (RL4)", async (t) => {
	const port = await serve(t, 20, relayMethods());
	await target(t, port, undefined, 300);
	const attacker = await dial(t, port, 20, 32);
	const from = Date.now();
	const s = await openStreamName(attacker, "node.relay.connect", [peer(31)]);
	for (;;) {
		const r = await streamRecv(s).then((x) => (x.done ? "done" : ""), fail);
		if (r) break;
	}
	assert.ok(Date.now() - from < 5000);
});

test("handshakes over a relay push out only those over the same relay (RL2)", () => {
	const g = createGate({ ...DEFAULT_LIMITS, handshakes: 16 });
	const closed: string[] = [];
	const come = (name: string, ip: string, relay?: Uint8Array) => {
		const a = admitConn(g, ip, relay);
		if (a) a.close = () => closed.push(name);
		return a;
	};
	come("direct", "192.0.2.1");
	come("local", "");
	for (let i = 0; i < 100; i++) come(`a${i}`, "", peer(1));
	for (let i = 0; i < 5; i++) come(`b${i}`, "", peer(2));
	assert.equal(g.handshakes.size, 2 + 4 + 4, "a quarter for each relay");
	assert.equal(closed.length, 97);
	assert.ok(closed.every((x) => /^[ab]/.test(x)) && !closed.includes("a96") && closed.at(-1) === "b0");
	for (const a of [...g.handshakes]) releaseConn(g, a);
	assert.deepEqual([g.total, g.handshakes.size], [0, 0]);
});

/** A relay that lies: it sends `wishes` at once, never answers `node.relay.accept` and counts its calls. */
function liar(wishes: number, ends = false) {
	const seen = { reserve: 0, accept: 0 };
	const never = (signal: AbortSignal) => new Promise<null>((r) => signal.addEventListener("abort", () => r(null), { once: true }));
	const methods: ServiceMethod[] = [
		{
			name: "node.relay.reserve",
			id: RELAY_IDS.reserve,
			kind: KIND.output,
			stream: async (c, _in, out, signal) => {
				seen.reserve++;
				for (let i = 0; i <= wishes; i++) await out([i, c.peer!]);
				return ends ? null : never(signal);
			},
		},
		{ name: "node.relay.accept", id: RELAY_IDS.accept, kind: KIND.duplex, stream: (_c, _in, _out, signal) => (seen.accept++, never(signal)) },
	];
	return { seen, methods };
}

test("a relay that lies gets no more connections than another one (RL2, RL4)", async (t) => {
	const { seen, methods } = liar(400);
	// so many places that none of its connections has to make room for another one
	const c = await target(t, await serve(t, 20, methods), 1024);
	await sleep(400);
	assert.equal(seen.accept, RELAY_ACCEPT_RATE, "in the first second");
	await sleep(6_500);
	assert.equal(seen.accept, RELAY_ACCEPTS, "at the same time");
	assert.ok(!c.closed);
});

test("a relay that ends every reservation at once is not asked without a pause (RL4)", async (t) => {
	const { seen, methods } = liar(0, true);
	const port = await serve(t, 20, methods);
	const dir = mkdtempSync(join(tmpdir(), "alligator-relay-limits-"));
	writeFileSync(join(dir, "node.seed"), "1f".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, relay: { use: [`/ip4/127.0.0.1/tcp/${port}/alg-relay/${peerIdText(peer(20))}`] } }));
	const n = await runNode(join(dir, "node.json"), {});
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	for (let i = 0; i < 200 && !seen.reserve; i++) await sleep(20);
	await sleep(500);
	assert.equal(seen.reserve, 1);
});

/** The methods of a relay, called without a connection. */
function bare() {
	const [reserve, connect, accept] = relayMethods() as { stream: (c: Call, input: AsyncIterable<Value>, out: (v: Value) => Promise<void>, signal: AbortSignal) => Promise<Value> }[];
	const none = (async function* () {})();
	const call = (own: number, ...args: Value[]) => ({ args, peer: peer(own) }) as unknown as Call;
	const { signal } = new AbortController();
	return {
		reserve: (own: number, out: (v: Value) => Promise<void>) => reserve!.stream(call(own), none, out, signal).then(() => "done", fail),
		connect: (own: number, to: number, input: AsyncIterable<Value> = none) => connect!.stream(call(own, peer(to)), input, async () => {}, signal).then(() => "done", fail),
		accept: (own: number, id: Value, out: (v: Value) => Promise<void>) => accept!.stream(call(own, id), (async function* () { await new Promise(() => {}); })(), out, signal).then(() => "done", fail),
	};
}

test("a holder that takes no wishes loses its reservation, and they do not pile up (RL5)", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const r = bare();
	let taken = 0;
	const held = r.reserve(31, () => (taken++ === 0 ? Promise.resolve() : new Promise(() => {})));
	await turns();
	const calls = Array.from({ length: RELAY_WISHES + 4 }, (_, i) => r.connect(100 + i, 31));
	await turns();
	// one is being sent, 16 wait
	assert.deepEqual(await Promise.all(calls.slice(RELAY_WISHES + 1)), Array(3).fill("429 relayed connections"));
	t.mock.timers.tick(RELAY_TAKE_MS);
	assert.equal(await held, "504 wishes not taken");
	assert.equal(await r.connect(99, 31), "503 no reservation");
	// a new reservation ends the old one at once, also while that one sends
	const old = r.reserve(31, () => new Promise(() => {}));
	void r.reserve(31, async () => {});
	assert.equal(await old, "done");
});

test("a connection saves up one second at most (RL6)", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
	const r = bare();
	const ids: Value[] = [];
	void r.reserve(31, async (v) => void ids.push((v as Value[])[0]!));
	await turns();
	let go = () => {};
	const paused = new Promise<void>((res) => (go = res));
	const chunk = new Uint8Array(10_000);
	const input = async function* () {
		await paused;
		for (;;) yield chunk;
	};
	void r.connect(32, 31, input());
	await turns();
	let bytes = 0;
	void r.accept(31, ids[1]!, async (v) => void (bytes += (v as Uint8Array).length));
	await turns();
	t.mock.timers.tick(3_600_000);
	go();
	for (let i = 0; i < 20; i++) await turns();
	assert.equal(bytes, RELAY_RATE, "after an hour without a byte");
	for (let i = 0; i < 100; i++) {
		t.mock.timers.tick(10);
		await turns();
	}
	assert.ok(Math.abs(bytes - 2 * RELAY_RATE) <= 20_000, `${bytes} a second later`);
});

test("the word of one peer that came by itself is not enough for an own address (RL7)", () => {
	const [a, b] = ["198.51.100.7", "203.0.113.9"];
	assert.deepEqual(seenIps([{ ip: a, dialed: false }]), []);
	assert.deepEqual(seenIps([{ ip: a, dialed: false }, { ip: b, dialed: true }]), [b]);
	assert.deepEqual(seenIps([{ ip: a, dialed: false }, { ip: b, dialed: false }, { ip: a, dialed: false }]), [a]);
});
