import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { toHex } from "./bytes.ts";
import { bundle, padFrames, padMessage, padme, padTarget } from "./bundle.ts";
import { decodeFrames, encodeFrames } from "./frames.ts";
import { withMetadataLevel } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { closeRpc, createService, invoke, sentStats, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello, MAX_PLAINTEXT, recv, send } from "./transport.ts";

type PaddingVectors = {
	padme: { n: number; padme: number; target: number }[];
	padded: { name: string; done_bytes: number; level: number; length: number; size: number; padding: string }[];
};
const v = JSON.parse(readFileSync(new URL("../../vectors/padding.json", import.meta.url), "utf8")) as PaddingVectors;

test("Padding-Vektoren", () => {
	for (const p of v.padme) {
		assert.equal(padme(p.n), p.padme, `Padmé(${p.n})`);
		assert.equal(padTarget(p.n), p.target, `Ziel(${p.n})`);
	}
	for (const p of v.padded) {
		const msg = encodeFrames([{ type: "done", id: 1, result: new Uint8Array(p.done_bytes) }]);
		assert.equal(msg.length, p.length, p.name);
		const out = padMessage(msg, p.level);
		assert.equal(out.length, p.size, p.name);
		assert.equal(toHex(out.subarray(msg.length)), p.padding, p.name);
		const fs = decodeFrames(out);
		assert.equal(fs[0]!.type, "done");
		for (const f of fs.slice(1)) assert.ok(f.type === "pad" && f.bytes.every((b) => b === 0), p.name);
	}
});

test("PAD-Frames für jede Länge", () => {
	for (let d = 3; d <= MAX_PLAINTEXT; d++) assert.equal(padFrames(d).length, d, String(d));
	const call = encodeFrames([{ type: "call", id: 1, method: 8, args: ["hi"] }]);
	assert.equal(padMessage(call, 1).length, 64, "echo");
});

test("Bündel", () => {
	const got = bundle([new Uint8Array(40000), new Uint8Array(25519), new Uint8Array(1), new Uint8Array(1)]);
	assert.deepEqual(
		got.map((m) => m.length),
		[MAX_PLAINTEXT, 2],
	);
	assert.deepEqual(bundle([]), []);
});

const seed = (b: number) => new Uint8Array(32).fill(b);
const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0]! }]);

async function pair(t: { after: (f: () => void) => void }, level = 0) {
	const conns: RpcConn[] = [];
	const server = serveNode(service, {
		accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 },
		// Der Aufrufer hält höchstens 64 Aufrufe offen (SPEC 6.5); die übliche Grenze reicht.
		onConn: (c) => conns.push(c),
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const sc = await connectHello(
		{ host: "127.0.0.1", port: (server.address() as AddressInfo).port },
		{ profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId },
		{ features: withMetadataLevel(0n, level), manifestHash: service.manifestHash, tokenRefs: [] },
	);
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return { sc, conns };
}

test("100 gleichzeitige Aufrufe: deutlich weniger als 100 Nachrichten", async (t) => {
	const { sc, conns } = await pair(t);
	const c = serveRpc(sc, service);
	t.after(() => closeRpc(c));
	assert.equal(await invoke(c, 8, ["vorher"]), "vorher");
	const s = conns[0]!;
	const c0 = sentStats(c);
	const s0 = sentStats(s);
	const res = await Promise.all(Array.from({ length: 100 }, (_, i) => invoke(c, 8, [i])));
	assert.deepEqual(
		res,
		Array.from({ length: 100 }, (_, i) => i),
	);
	const c1 = sentStats(c);
	const s1 = sentStats(s);
	assert.equal(c1.frames - c0.frames, 100);
	t.diagnostic(`Client: 100 CALL in ${c1.messages - c0.messages} Nachrichten; Server: 100 DONE in ${s1.messages - s0.messages} Nachrichten`);
	assert.ok(c1.messages - c0.messages <= 50 && s1.messages - s0.messages <= 50);
});

test("Padding auf der Leitung (Stufe 1)", async (t) => {
	const { sc } = await pair(t, 1);
	t.after(() => sc.socket.destroy());
	for (const k of [0, 100, 5000, 63480]) {
		send(sc, encodeFrames([{ type: "call", id: 1, method: 8, args: [new Uint8Array(k)] }]));
		const m = await recv(sc);
		const done = encodeFrames([decodeFrames(m)[0]!]);
		const z = padTarget(done.length);
		assert.equal(m.length, z - done.length >= 3 ? z : done.length, `${k} Byte`);
	}
});
