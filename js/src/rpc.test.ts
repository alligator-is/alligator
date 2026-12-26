import assert from "node:assert/strict";
import type { AddressInfo, Server } from "node:net";
import { test } from "node:test";
import { equalBytes } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { HASH_SIZE } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { admitConn, admitPeer, createGate, DEFAULT_LIMITS, handshakeDone, ipKey, rejectReason, releaseConn, serveNode, type Limits } from "./limits.ts";
import { createManifestCache, METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { callError, closeRpc, CODE, createService, describe, invoke, invokeName, isCallError, serveRpc, truncateUtf8, type RpcConfig, type RpcConn, type Service } from "./rpc.ts";
import { acceptHello, connectHello, recv, send, type AcceptOptions, type SecureConn } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };

function testService(gate?: { block: Promise<void>; started: () => void }): Service {
	return createService([
		{
			name: "echo",
			id: 8,
			describe: { desc: "returns the argument" },
			handler: (c) => {
				if (c.args.length !== 1) throw callError(CODE.badRequest, "one argument");
				return c.args[0]!;
			},
		},
		{
			name: "fail",
			id: 9,
			handler: (c) => {
				switch (c.args[0]) {
					case "app":
						throw callError(1001, "no space");
					case "600":
						throw callError(600, "not allowed");
					case "nan":
						return (() => {}) as unknown as Value;
				}
				throw new Error("secret detail");
			},
		},
		{
			name: "block",
			id: 10,
			handler: async (_c, signal) => {
				gate?.started();
				await new Promise<void>((resolve, reject) => {
					gate?.block.then(resolve);
					signal.addEventListener("abort", () => reject(new Error("aborted")));
				});
				return "released";
			},
		},
		{ name: "whoami", id: 11, handler: (c) => c.peer! },
	]);
}

type Node = { server: Server; port: number; conns: RpcConn[]; next: () => Promise<RpcConn> };

async function startNode(t: { after: (f: () => void) => void }, service: Service, rpc: RpcConfig = {}, limits?: Limits): Promise<Node> {
	const conns: RpcConn[] = [];
	const waiting: Array<(c: RpcConn) => void> = [];
	const server = serveNode(service, {
		accept: acceptOpts,
		rpc,
		limits,
		onConn: (c) => {
			conns.push(c);
			waiting.shift()?.(c);
		},
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return { server, port: (server.address() as AddressInfo).port, conns, next: () => (conns.length > 0 ? Promise.resolve(conns.at(-1)!) : new Promise((r) => waiting.push(r))) };
}

async function dial(t: { after: (f: () => void) => void }, n: Node, service: Service, rpc: RpcConfig = {}): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port: n.port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, service, rpc);
	t.after(() => closeRpc(c));
	return c;
}

const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);

test("echo, manifest and $describe", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc);
	const cache = createManifestCache();
	const c = await dial(t, n, svc, { cache });
	for (let i = 0; i < 3; i++) assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
	assert.equal(cache.entries.size, 1);
	const m = new Map<string | number, Value>([["a", [1, 1.5, null]], [7, false]]);
	assert.deepEqual(await invoke(c, 8, [m]), m);
	const d = (await describe(c)) as { echo: { desc: string } };
	assert.equal(d.echo.desc, "returns the argument");
	await assert.rejects(invokeName(c, "doesnotexist"), (e) => codeOf(e) === CODE.notFound);
	assert.ok(equalBytes((await invokeName(c, "whoami")) as Uint8Array, createIdentity(seed(1), "classic").peerId));
});

test("error codes", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc);
	const c = await dial(t, n, svc);
	const cases: Array<[number, Value[], number, string | undefined]> = [
		[99, [], CODE.notFound, undefined],
		[METHOD.token, [new Uint8Array(16)], CODE.notFound, undefined], // unknown token-ref
		[METHOD.token, [], CODE.badRequest, "token-ref expected"],
		[7, [], CODE.notFound, undefined],
		[METHOD.manifest, ["x"], CODE.badRequest, undefined],
		[8, [], CODE.badRequest, "one argument"],
		[9, ["app"], 1001, "no space"],
		[9, ["600"], CODE.internal, undefined],
		[9, ["other"], CODE.internal, undefined],
		[9, ["nan"], CODE.internal, undefined],
	];
	for (const [method, args, code, message] of cases) {
		await assert.rejects(invoke(c, method, args), (e) => isCallError(e) && e.callCode === code && e.callMessage === message, `${method} ${String(args)}`);
	}
	assert.equal(await invoke(c, 8, ["still there"]), "still there");
});

test("responder waits for the initiator's first message", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc);
	const c = await dial(t, n, svc);
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(n.conns.length, 0, "nobody hears of a connection before");
	await invoke(c, 8, ["x"]);
	assert.equal(await invoke(await n.next(), 8, ["now"]), "now");
});

test("too many incoming calls: 429", async (t) => {
	let release!: () => void;
	const block = new Promise<void>((r) => (release = r));
	let started = 0;
	let onStarted!: () => void;
	const twoStarted = new Promise<void>((r) => (onStarted = r));
	const svc = testService({ block, started: () => ++started === 2 && onStarted() });
	const n = await startNode(t, svc, { maxInbound: 2 });
	const c = await dial(t, n, svc);
	const pending = [invoke(c, 10), invoke(c, 10)];
	await twoStarted;
	await assert.rejects(invoke(c, 8, ["x"]), (e) => codeOf(e) === CODE.tooMany);
	release();
	assert.deepEqual(await Promise.all(pending), ["released", "released"]);
	assert.equal(await invoke(c, 8, ["x"]), "x");
});

test("cancellation frees the ID only after ERROR 499", async (t) => {
	let onStarted!: () => void;
	const started = new Promise<void>((r) => (onStarted = r));
	const svc = testService({ block: new Promise(() => {}), started: () => onStarted() });
	const n = await startNode(t, svc);
	const c = await dial(t, n, svc);
	const ac = new AbortController();
	const p = invoke(c, 10, [], ac.signal);
	await started;
	ac.abort();
	await assert.rejects(p);
	assert.equal(c.out.size, 1, "ID stays in use");
	for (let i = 0; i < 200 && c.out.size > 0; i++) await new Promise((r) => setTimeout(r, 5));
	assert.equal(c.out.size, 0, "ID free after ERROR 499");
	assert.equal(await invoke(c, 8, ["x"]), "x");
});

async function rawPeer(t: { after: (f: () => void) => void }, n: Node): Promise<SecureConn> {
	const sc = await connectHello({ host: "127.0.0.1", port: n.port }, clientCfg, { features: 0n, manifestHash: new Uint8Array(HASH_SIZE), tokenRefs: [] });
	t.after(() => sc.socket.destroy());
	return sc;
}

const sendFrames = (sc: SecureConn, ...frames: Frame[]) => send(sc, encodeFrames(frames));
async function recvFrame(sc: SecureConn): Promise<Frame> {
	const fs = decodeFrames(await recv(sc));
	assert.equal(fs.length, 1);
	return fs[0]!;
}

test("raw frames: cancellation, ITEM, ignored frames, connection errors", async (t) => {
	const svc = testService({ block: new Promise(() => {}), started: () => {} });
	const n = await startNode(t, svc);
	let sc = await rawPeer(t, n);
	assert.equal(encodeFrames([{ type: "call", id: 5, method: 8, args: ["hi"] }]).length, 8);
	sendFrames(sc, { type: "call", id: 5, method: 8, args: ["hi"] });
	assert.deepEqual(await recvFrame(sc), { type: "done", id: 5, result: "hi" });
	sendFrames(sc, { type: "call", id: 1, method: 10, args: [] });
	sendFrames(sc, { type: "error", id: 1, code: CODE.canceled });
	assert.deepEqual(await recvFrame(sc), { type: "error", id: 1, code: CODE.canceled });
	sendFrames(sc, { type: "call", id: 1, method: 10, args: [] });
	sendFrames(sc, { type: "item", id: 1, value: "x" });
	assert.deepEqual(await recvFrame(sc), { type: "error", id: 1, code: CODE.badRequest });
	sendFrames(
		sc,
		{ type: "done", id: 77 },
		{ type: "credit", id: 3, n: 8 },
		{ type: "pad", bytes: new Uint8Array(10) },
		{ type: "notify", method: 8, args: [] },
		{ type: "call", id: 3, method: 8, args: ["onward"] },
	);
	assert.deepEqual(await recvFrame(sc), { type: "done", id: 3, result: "onward" });

	sc = await rawPeer(t, n);
	sendFrames(sc, { type: "call", id: 2, method: 8, args: ["x"] }); // wrong parity
	await assert.rejects(recv(sc));
	sc = await rawPeer(t, n);
	sendFrames(sc, { type: "call", id: 1, method: 10, args: [] }, { type: "call", id: 1, method: 10, args: [] });
	await assert.rejects(recv(sc));
	sc = await rawPeer(t, n);
	send(sc, Uint8Array.of(0x84, 0x01));
	await assert.rejects(recv(sc));
});

test("received codes and connection loss", async (t) => {
	const { createServer } = await import("node:net");
	const codes = [200, 502, 999, 1000];
	const server = createServer(async (socket) => {
		try {
			const sc = await acceptHello(socket, acceptOpts, { features: 0n, manifestHash: new Uint8Array(HASH_SIZE), tokenRefs: [] });
			for (let i = 0; ; i++) {
				const [f] = decodeFrames(await recv(sc));
				if (i >= codes.length) return sc.socket.destroy();
				send(sc, encodeFrames([{ type: "error", id: (f as { id: number }).id, code: codes[i]! }]));
			}
		} catch {
			socket.destroy();
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => server.close());
	const sc = await connectHello({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }, clientCfg, { features: 0n, manifestHash: new Uint8Array(HASH_SIZE), tokenRefs: [] });
	const c = serveRpc(sc, undefined);
	for (const want of [500, 500, 500, 1000, CODE.connectionLost]) await assert.rejects(invoke(c, 8), (e) => codeOf(e) === want, String(want));
	await c.done;
	await assert.rejects(invoke(c, 8), (e) => codeOf(e) === CODE.connectionLost);
});

test("idle timeout", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc, { idleTimeoutMs: 80 });
	const c = await dial(t, n, svc, { idleTimeoutMs: 0 });
	await invoke(c, 8, ["x"]);
	await Promise.race([c.done, new Promise((_, rej) => setTimeout(() => rej(new Error("idle timeout does not fire")), 2000))]);
});

test("limits per 9.2", () => {
	let g = createGate({ total: 3, perPeer: 1, perIp: 2, handshakes: 3, handshakeRate: 100, keyFetchesPerIp: 10 });
	const a1 = admitConn(g, "192.0.2.1");
	assert.ok(a1 && admitConn(g, "::ffff:192.0.2.1"));
	assert.equal(admitConn(g, "192.0.2.1"), undefined, "per IPv4");
	const a3 = admitConn(g, "2001:db8::1")!;
	assert.equal(admitConn(g, "2001:db8:0:0:ffff::1"), undefined, "total");
	releaseConn(g, a1!);
	releaseConn(g, a1!);
	const a4 = admitConn(g, "2001:db8::ffff")!;
	assert.ok(a4, "after release");
	assert.equal(ipKey("2001:db8::1"), ipKey("2001:0db8:0000:0000:ffff::1"));
	assert.notEqual(ipKey("2001:db8::1"), ipKey("2001:db8:0:1::1"));
	assert.deepEqual(["::ffff:192.0.2.1", "::ffff:c000:201", "0:0:0:0:0:FFFF:c000:0201"].map(ipKey), Array(3).fill("192.0.2.1"));
	const p = createIdentity(seed(1), "classic").peerId;
	assert.ok(admitPeer(g, a3, p));
	assert.ok(!admitPeer(g, a4, p), "per peer");
	releaseConn(g, a3);
	assert.ok(!admitPeer(g, a3, p), "one that is gone counts no more");
	assert.ok(admitPeer(g, a4, p));

	let now = 1_000_000;
	g = createGate({ ...DEFAULT_LIMITS, handshakeRate: 2 });
	g.now = () => now;
	handshakeDone(g, admitConn(g, "192.0.2.1")!);
	handshakeDone(g, admitConn(g, "192.0.2.1")!);
	assert.equal(admitConn(g, "192.0.2.1"), undefined, "Rate");
	now += 1000;
	assert.ok(admitConn(g, "192.0.2.1"));

	g = createGate({ ...DEFAULT_LIMITS, handshakes: 1 });
	const a = admitConn(g, "192.0.2.1")!;
	assert.equal(admitConn(g, "192.0.2.2"), undefined, "running handshakes");
	assert.equal(rejectReason(g, "192.0.2.2"), "handshakes");
	handshakeDone(g, a);
	assert.ok(admitConn(g, "192.0.2.2"));

	// what the audit log says, also while the table of handshakes is full
	for (const [limits, why] of [[{ perIp: 2, handshakeRate: 100 }, "ip"], [{ perIp: 100, handshakeRate: 2 }, "rate"]] as const) {
		g = createGate({ ...DEFAULT_LIMITS, ...limits, handshakes: 2 });
		for (let i = 0; i < 2; i++) assert.ok(admitConn(g, "192.0.2.1"));
		assert.deepEqual([admitConn(g, "192.0.2.1"), rejectReason(g, "192.0.2.1")], [undefined, why]);
	}
});

test("listener: limit per peer ID", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc, {}, { ...DEFAULT_LIMITS, perPeer: 1 });
	await invoke(await dial(t, n, svc), 8, ["x"]); // it counts from its first message on
	await assert.rejects(
		connectHello({ host: "127.0.0.1", port: n.port }, clientCfg, { features: 0n, manifestHash: svc.manifestHash, tokenRefs: [] }),
		(e) => (e as { code?: string }).code === "handshake",
	);
});

test("error text truncated to 1024 bytes at a character boundary", () => {
	const enc = new TextEncoder();
	const a = truncateUtf8("ü".repeat(600), 1024);
	assert.equal(enc.encode(a).length, 1024);
	const b = truncateUtf8("a" + "ü".repeat(600), 1024);
	assert.equal(enc.encode(b).length, 1023);
	assert.equal(truncateUtf8("😀".repeat(300), 1024), "😀".repeat(256));
	assert.equal(truncateUtf8("short", 1024), "short");
});

test("more own calls than maxOutbound wait instead of 429", async (t) => {
	let release!: () => void;
	const block = new Promise<void>((r) => (release = r));
	let started = 0;
	let onTwo!: () => void;
	const two = new Promise<void>((r) => (onTwo = r));
	const svc = testService({ block, started: () => ++started === 2 && onTwo() });
	const n = await startNode(t, svc, { maxInbound: 2 });
	const c = await dial(t, n, svc, { maxOutbound: 2 });
	const pending = [invoke(c, 10), invoke(c, 10), invoke(c, 10)];
	await two;
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(started, 2, "third call waits at the caller");
	assert.equal(c.out.size, 2);
	release();
	assert.deepEqual(await Promise.all(pending), ["released", "released", "released"]);
});

test("waiting for a slot can be cancelled", async (t) => {
	const svc = testService({ block: new Promise(() => {}), started: () => {} });
	const n = await startNode(t, svc);
	const c = await dial(t, n, svc, { maxOutbound: 1 });
	void invoke(c, 10).catch(() => {});
	const ac = new AbortController();
	const p = invoke(c, 8, ["x"], ac.signal);
	ac.abort();
	await assert.rejects(p);
	assert.equal(c.waiters.length, 0);
});

