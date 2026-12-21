import assert from "node:assert/strict";
import type { AddressInfo, Server } from "node:net";
import { test } from "node:test";
import { equalBytes } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { HASH_SIZE } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { admitConn, admitPeer, createGate, DEFAULT_LIMITS, handshakeDone, ipKey, releaseConn, serveNode, type Limits } from "./limits.ts";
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
			describe: { desc: "gibt das Argument zurück" },
			handler: (c) => {
				if (c.args.length !== 1) throw callError(CODE.badRequest, "ein Argument");
				return c.args[0]!;
			},
		},
		{
			name: "fail",
			id: 9,
			handler: (c) => {
				switch (c.args[0]) {
					case "app":
						throw callError(1001, "kein Platz");
					case "600":
						throw callError(600, "unzulässig");
					case "nan":
						return (() => {}) as unknown as Value;
				}
				throw new Error("geheimes Detail");
			},
		},
		{
			name: "block",
			id: 10,
			handler: async (_c, signal) => {
				gate?.started();
				await new Promise<void>((resolve, reject) => {
					gate?.block.then(resolve);
					signal.addEventListener("abort", () => reject(new Error("abgebrochen")));
				});
				return "frei";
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

test("echo, Manifest und $describe", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc);
	const cache = createManifestCache();
	const c = await dial(t, n, svc, { cache });
	for (let i = 0; i < 3; i++) assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
	assert.equal(cache.entries.size, 1);
	const m = new Map<string | number, Value>([["a", [1, 1.5, null]], [7, false]]);
	assert.deepEqual(await invoke(c, 8, [m]), m);
	const d = (await describe(c)) as { echo: { desc: string } };
	assert.equal(d.echo.desc, "gibt das Argument zurück");
	await assert.rejects(invokeName(c, "gibtsnicht"), (e) => codeOf(e) === CODE.notFound);
	assert.ok(equalBytes((await invokeName(c, "whoami")) as Uint8Array, createIdentity(seed(1), "classic").peerId));
});

test("Fehlercodes", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc);
	const c = await dial(t, n, svc);
	const cases: Array<[number, Value[], number, string | undefined]> = [
		[99, [], CODE.notFound, undefined],
		[METHOD.token, [new Uint8Array(16)], CODE.notFound, undefined], // unbekannte token-ref
		[METHOD.token, [], CODE.badRequest, "token-ref erwartet"],
		[7, [], CODE.notFound, undefined],
		[METHOD.manifest, ["x"], CODE.badRequest, undefined],
		[8, [], CODE.badRequest, "ein Argument"],
		[9, ["app"], 1001, "kein Platz"],
		[9, ["600"], CODE.internal, undefined],
		[9, ["other"], CODE.internal, undefined],
		[9, ["nan"], CODE.internal, undefined],
	];
	for (const [method, args, code, message] of cases) {
		await assert.rejects(invoke(c, method, args), (e) => isCallError(e) && e.callCode === code && e.callMessage === message, `${method} ${String(args)}`);
	}
	assert.equal(await invoke(c, 8, ["noch da"]), "noch da");
});

test("Responder wartet auf die erste Nachricht des Initiators", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc);
	const c = await dial(t, n, svc);
	const s = await n.next();
	await assert.rejects(invoke(s, 8, ["zu früh"], AbortSignal.timeout(100)));
	assert.equal(s.out.size, 0, "kein CALL gesendet");
	await invoke(c, 8, ["x"]);
	assert.equal(await invoke(s, 8, ["jetzt"]), "jetzt");
});

test("zu viele eingehende Aufrufe: 429", async (t) => {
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
	assert.deepEqual(await Promise.all(pending), ["frei", "frei"]);
	assert.equal(await invoke(c, 8, ["x"]), "x");
});

test("Abbruch gibt die ID erst nach ERROR 499 frei", async (t) => {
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
	assert.equal(c.out.size, 1, "ID bleibt belegt");
	for (let i = 0; i < 200 && c.out.size > 0; i++) await new Promise((r) => setTimeout(r, 5));
	assert.equal(c.out.size, 0, "ID nach ERROR 499 frei");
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

test("Frames direkt: Abbruch, ITEM, ignorierte Frames, Verbindungsfehler", async (t) => {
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
		{ type: "call", id: 3, method: 8, args: ["weiter"] },
	);
	assert.deepEqual(await recvFrame(sc), { type: "done", id: 3, result: "weiter" });

	sc = await rawPeer(t, n);
	sendFrames(sc, { type: "call", id: 2, method: 8, args: ["x"] }); // falsche Parität
	await assert.rejects(recv(sc));
	sc = await rawPeer(t, n);
	sendFrames(sc, { type: "call", id: 1, method: 10, args: [] }, { type: "call", id: 1, method: 10, args: [] });
	await assert.rejects(recv(sc));
	sc = await rawPeer(t, n);
	send(sc, Uint8Array.of(0x84, 0x01));
	await assert.rejects(recv(sc));
});

test("empfangene Codes und Verbindungsverlust", async (t) => {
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

test("Idle-Timeout", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc, { idleTimeoutMs: 80 });
	const c = await dial(t, n, svc, { idleTimeoutMs: 0 });
	await invoke(c, 8, ["x"]);
	await Promise.race([c.done, new Promise((_, rej) => setTimeout(() => rej(new Error("Idle-Timeout greift nicht")), 2000))]);
});

test("Grenzen nach 9.2", () => {
	let g = createGate({ total: 3, perPeer: 1, perIp: 2, handshakes: 3, handshakeRate: 100 });
	const a1 = admitConn(g, "192.0.2.1");
	assert.ok(a1 && admitConn(g, "::ffff:192.0.2.1"));
	assert.equal(admitConn(g, "192.0.2.1"), undefined, "pro IPv4");
	const a3 = admitConn(g, "2001:db8::1")!;
	assert.equal(admitConn(g, "2001:db8:0:0:ffff::1"), undefined, "insgesamt");
	releaseConn(g, a1!);
	releaseConn(g, a1!);
	const a4 = admitConn(g, "2001:db8::ffff")!;
	assert.ok(a4, "nach Freigabe");
	assert.equal(ipKey("2001:db8::1"), ipKey("2001:0db8:0000:0000:ffff::1"));
	assert.notEqual(ipKey("2001:db8::1"), ipKey("2001:db8:0:1::1"));
	const p = createIdentity(seed(1), "classic").peerId;
	assert.ok(admitPeer(g, a3, p));
	assert.ok(!admitPeer(g, a4, p), "pro Peer");
	releaseConn(g, a3);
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
	assert.equal(admitConn(g, "192.0.2.2"), undefined, "laufende Handshakes");
	handshakeDone(g, a);
	assert.ok(admitConn(g, "192.0.2.2"));
});

test("Listener: Grenze pro Peer-ID", async (t) => {
	const svc = testService();
	const n = await startNode(t, svc, {}, { ...DEFAULT_LIMITS, perPeer: 1 });
	await dial(t, n, svc);
	await assert.rejects(
		connectHello({ host: "127.0.0.1", port: n.port }, clientCfg, { features: 0n, manifestHash: svc.manifestHash, tokenRefs: [] }),
		(e) => (e as { code?: string }).code === "handshake",
	);
});

test("Fehlertext an einer Zeichengrenze auf 1024 Byte gekürzt", () => {
	const enc = new TextEncoder();
	const a = truncateUtf8("ü".repeat(600), 1024);
	assert.equal(enc.encode(a).length, 1024);
	const b = truncateUtf8("a" + "ü".repeat(600), 1024);
	assert.equal(enc.encode(b).length, 1023);
	assert.equal(truncateUtf8("😀".repeat(300), 1024), "😀".repeat(256));
	assert.equal(truncateUtf8("kurz", 1024), "kurz");
});

test("mehr eigene Aufrufe als maxOutbound warten statt 429", async (t) => {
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
	assert.equal(started, 2, "dritter Aufruf wartet beim Aufrufer");
	assert.equal(c.out.size, 2);
	release();
	assert.deepEqual(await Promise.all(pending), ["frei", "frei", "frei"]);
});

test("Warten auf einen Platz lässt sich abbrechen", async (t) => {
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

