/**
 * A fast stream with `queue` may have as many items on the way as may wait (SPEC 5.7), where there are no datagrams.
 * Same tests as go/fast_window_test.go.
 */
import assert from "node:assert/strict";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { test } from "node:test";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { relayConnect, relayListen, relayMethods } from "./relay.ts";
import { closeRpc, createService, notifyId, openStream, openStreamName, serveRpc, streamRecv, streamSend, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { connectHello, recv, send, type SecureConn } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const queued = (queue: number) => ({ delivery: "fast", queue });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hs = (own: number, remote?: number): HandshakeConfig => ({ profile: "classic", appKey: "test", seed: seed(own), ...(remote === undefined ? {} : { remote: createIdentity(seed(remote), "classic").peerId }) });

async function until(what: string, ready: () => boolean): Promise<void> {
	for (const end = Date.now() + 10_000; !ready(); await sleep(1)) assert.ok(Date.now() < end, what);
}

const listening = async (s: Server): Promise<number> => {
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	return (s.address() as AddressInfo).port;
};

function serve(t: T, own: number, methods: ServiceMethod[], onConn?: (c: RpcConn) => void, maxInbound?: number): Server {
	const conns = new Set<RpcConn>();
	const server = serveNode(createService(methods), { accept: { handshake: hs(own), failureDelayMs: 0 }, onConn: (c) => (conns.add(c), onConn?.(c)), rpc: maxInbound ? { maxInbound } : {} });
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return server;
}

/** The other side written by hand. */
async function raw(t: T, port: number): Promise<{ say: (...frames: Frame[]) => void; hear: (n: number) => Promise<Frame[]> }> {
	const sc: SecureConn = await connectHello({ host: "127.0.0.1", port }, hs(1, 2), { features: 0n, tokenRefs: [] });
	t.after(() => sc.socket.destroy());
	const hear = async (n: number) => {
		const all: Frame[] = [];
		while (all.length < n) all.push(...decodeFrames(await recv(sc)));
		assert.equal(all.length, n);
		return all;
	};
	return { say: (...frames) => send(sc, encodeFrames(frames)), hear };
}

const items = (id: number, n: number): Frame[] => Array.from({ length: n }, (_, i) => ({ type: "item", id, value: i }));
const credit = (id: number, n: number): Frame => ({ type: "credit", id, n });
const tooMany = (id: number): Frame => ({ type: "error", id, code: CODE.badRequest });

test("the callee lets as many items come as may wait, and not one more", async (t) => {
	const stay = (name: string, id: number, queue: number): ServiceMethod => ({ name, id, kind: KIND.input, describe: queued(queue), stream: async (_c, _i, _o, signal) => new Promise((r) => signal.addEventListener("abort", () => r(null))) });
	const port = await listening(serve(t, 2, [stay("wide", 40, 20), stay("usual", 41, 16), stay("by 8", 42, 24)]));
	for (const [method, window, more] of [[40, 20, [4]], [41, 16, []], [42, 24, [4, 4]]] as const) {
		const { say, hear } = await raw(t, port);
		say({ type: "call", id: 1, method, args: [] });
		const [said, ...credits] = await hear(1 + more.length);
		assert.ok(said!.type === "notify" && said!.method === METHOD.fast);
		assert.deepEqual(credits, more.map((n) => credit(1, n)));
		say(...items(1, window), { type: "call", id: 3, method: 99, args: [] });
		assert.deepEqual(await hear(1), [{ type: "error", id: 3, code: CODE.notFound }]); // all the items were fine
		say(...items(1, 1));
		assert.deepEqual(await hear(1), [tooMany(1)]);
	}
});

// The caller knows the queue from $fast: for calls that run already, and right after the CALL.
test("the caller lets as many items come as may wait, and not one more", async (t) => {
	let c: RpcConn | undefined;
	const { say, hear } = await raw(t, await listening(serve(t, 2, [], (x) => (c = x))));
	say({ type: "pad", bytes: new Uint8Array(0) }); // now the other side may speak
	await until("no connection", () => !!c);
	const call = (id: number, method: number): Frame => ({ type: "call", id, method, args: [] });
	await openStream(c!, 40, KIND.output, []);
	assert.deepEqual(await hear(1), [call(0, 40)]);
	const said: Frame = { type: "notify", method: METHOD.fast, args: [[40, 20], [41, 16]] };
	say(said, said);
	assert.deepEqual(await hear(1), [credit(0, 4)]);
	const wide = await openStream(c!, 40, KIND.output, []);
	assert.deepEqual(await hear(2), [call(2, 40), credit(2, 4)]);
	await openStream(c!, 41, KIND.output, []);
	await openStream(c!, 40, KIND.output, []);
	assert.deepEqual(await hear(3), [call(4, 41), call(6, 40), credit(6, 4)]); // nothing for the queue of 16, and nothing twice
	say(...items(2, 20));
	await until("20 items", () => wide.entry.items.length === 20);
	say(...items(2, 1));
	assert.deepEqual(await hear(1), [tooMany(2)]);
});

/** Passes on everything to `port`, each direction by `delay` ms later. */
async function slowWay(t: T, port: number, delay: number): Promise<number> {
	const ends = new Set<Socket>();
	const pass = (from: Socket, to: Socket) => {
		ends.add(from);
		from.on("data", (b) => setTimeout(() => to.write(b), delay));
		from.on("error", () => {});
		from.on("close", () => setTimeout(() => to.destroy(), delay));
	};
	const server = createServer({ noDelay: true }, (from) => {
		const to = connect({ port, host: "127.0.0.1", noDelay: true });
		pass(from, to);
		pass(to, from);
	});
	t.after(() => {
		for (const s of ends) s.destroy();
		server.close();
	});
	return listening(server);
}

// 600 items a second with 100 ms there and back are 60 on the way: with 16 only every fourth would arrive. A stream
// has to bring as many as NOTIFY.
test("a fast stream with a queue on a slow way", { concurrency: true }, (t) => {
	for (const way of ["TCP", "a relay"]) void t.test(way, onASlowWay(way));
});

function onASlowWay(way: string) {
	return async (t: T & { diagnostic: (s: string) => void }) => {
		const [each, all, enough] = [30, 1200, 1080];
		const sendAll = async (out: (v: Value) => Promise<void> | void) => {
			const start = performance.now();
			for (let i = 0; i < all; i++) {
				if (i % each === 0) await sleep(Math.max(0, start + (i / each) * 50 - performance.now()));
				await out(i);
			}
		};
		const [got, notes]: Value[][] = [[], []];
		const methods: ServiceMethod[] = [
			...relayMethods(),
			{ name: "out", id: 200, kind: KIND.output, describe: queued(256), stream: async (_c, _i, out, signal) => (await sendAll(out), new Promise((r) => signal.addEventListener("abort", () => r(null)))) }, // what waits at the end would not go out
			{
				name: "in",
				id: 201,
				kind: KIND.input,
				describe: queued(256),
				stream: async (_c, input) => {
					for await (const v of input) got!.push(v);
					return null;
				},
			},
			{ name: "note", id: 202, kind: KIND.notify, describe: { delivery: "fast" }, handler: (c) => (notes!.push(c.args[0]!), null) },
		];
		const own = (n: number) => serve(t, n, methods, undefined, all); // no NOTIFY is one too many
		const port = await listening(own(30));
		const dial = async (to: number, own: number) => {
			const c = serveRpc(await connectHello({ host: "127.0.0.1", port: to }, hs(own, 30), { features: 0n, tokenRefs: [] }), undefined, {});
			t.after(() => closeRpc(c));
			return c;
		};
		let c = await dial(await slowWay(t, port, 50), 32);
		if (way !== "TCP") {
			const far = await dial(port, 31);
			const stop = new AbortController();
			t.after(() => stop.abort());
			await new Promise<void>((reserved, failed) => relayListen(far, own(31), stop.signal, reserved).catch(failed));
			c = serveRpc(await relayConnect(c, hs(32, 31), { features: 0n, tokenRefs: [] }), undefined, {});
			const inner = c;
			t.after(() => closeRpc(inner));
		}
		const out = await openStreamName(c, "out");
		const input = await openStreamName(c, "in");
		await until("no $fast", () => !!c.peerQueues?.has(201));
		const outputs: Value[] = [];
		const read = async () => {
			// up to the last one, which always arrives
			while (outputs.at(-1) !== all - 1) {
				const r = await streamRecv(out, AbortSignal.timeout(20_000));
				assert.ok(!r.done);
				outputs.push(r.value);
			}
		};
		await Promise.all([read(), sendAll((v) => streamSend(input, v)), sendAll((v) => notifyId(c, 202, [v]))]);
		await until("the last ones are missing", () => got!.at(-1) === all - 1 && notes!.at(-1) === all - 1);
		const came = { output: outputs.length, input: got!.length, notify: notes!.length };
		for (const [what, n] of Object.entries(came)) assert.ok(n >= enough, `${what}: only ${n} of ${all} arrived`);
		t.diagnostic(JSON.stringify(came));
	};
}
