import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { test } from "node:test";
import { equalBytes, fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { decodeHello, encodeHello, HASH_SIZE, type Hello } from "./hello.ts";
import { createIdentity, parsePeerId } from "./identity.ts";
import type { HandshakeConfig } from "./noise.ts";
import { accept, acceptHello, connect, connectHello, mayInitiate, recv, send, type AcceptOptions, type SecureConn } from "./transport.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/hello.json", import.meta.url), "utf8"));
const seed = (b: number) => new Uint8Array(32).fill(b);
const mh = new Uint8Array(HASH_SIZE);

test("HELLO vectors", () => {
	for (const x of v.valid) {
		const h: Hello = { features: BigInt(x.hello.features), manifestHash: fromHex(x.hello.manifest_hash), tokenRefs: x.hello.token_refs.map(fromHex) };
		if (x.initiator) h.peerId = parsePeerId(fromHex(x.hello.peer_id));
		const b = encodeHello(h, x.initiator);
		assert.equal(toHex(b), x.hex, x.name);
		assert.equal(b.length, x.size, x.name);
		const back = decodeHello(fromHex(x.hex), x.initiator);
		assert.equal(back.features, h.features, x.name);
		assert.equal(back.tokenRefs.length, h.tokenRefs.length, x.name);
		if (x.initiator) assert.ok(equalBytes(back.peerId!, h.peerId!), x.name);
	}
	for (const x of v.invalid) assert.throws(() => decodeHello(fromHex(x.hex), x.initiator), (e) => isAlligatorError(e, "hello"), x.reason);
});

function configs(): { client: HandshakeConfig; server: AcceptOptions } {
	return {
		client: { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId },
		server: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 },
	};
}

async function listenWith(handler: (socket: import("node:net").Socket) => Promise<SecureConn>): Promise<{ server: Server; port: number; accepted: Promise<SecureConn> }> {
	let resolve!: (c: SecureConn) => void, reject!: (e: unknown) => void;
	const accepted = new Promise<SecureConn>((a, b) => ((resolve = a), (reject = b)));
	accepted.catch(() => {});
	const server = createServer((socket) => handler(socket).then(resolve, reject));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { server, port: (server.address() as { port: number }).port, accepted };
}

test("HELLO exchange, levels and send lock of the responder", async () => {
	const { client, server: opts } = configs();
	for (const [cl, sl, want] of [[0, 0, 0], [1, 0, 1], [0, 1, 1], [1, 1, 1]] as const) {
		const { server, port, accepted } = await listenWith((s) => acceptHello(s, opts, { features: BigInt(sl), manifestHash: mh, tokenRefs: [] }));
		const c = await connectHello({ host: "127.0.0.1", port }, client, { features: BigInt(cl), manifestHash: mh, tokenRefs: [new Uint8Array(HASH_SIZE)] });
		const s = await accepted;
		assert.equal(c.level, want);
		assert.equal(s.level, want);
		assert.ok(equalBytes(s.remoteHello!.peerId!, createIdentity(seed(1), "classic").peerId));
		assert.equal(s.remoteHello!.tokenRefs.length, 1);
		assert.ok(mayInitiate(c));
		assert.ok(!mayInitiate(s), "responder locked before the first message");
		send(c, Uint8Array.of(0x80));
		await recv(s);
		assert.ok(mayInitiate(s));
		c.socket.destroy();
		s.socket.destroy();
		server.close();
	}
});

test("levels 2 and 3 are not defined: handshake fails", async () => {
	const { client, server: opts } = configs();
	for (const [cl, sl] of [[2, 0], [0, 2], [2, 2], [3, 0], [0, 3]] as const) {
		const { server, port } = await listenWith((s) => acceptHello(s, { ...opts, failureDelayMs: 0 }, { features: BigInt(sl), manifestHash: mh, tokenRefs: [] }));
		try {
			await assert.rejects(connectHello({ host: "127.0.0.1", port }, client, { features: BigInt(cl), manifestHash: mh, tokenRefs: [] }), `level ${cl}/${sl}`);
		} finally {
			server.close();
		}
	}
});

test("peer ID does not match the static key", async () => {
	const { client, server: opts } = configs();
	const { server, port, accepted } = await listenWith((s) => acceptHello(s, opts, { features: 0n, manifestHash: mh, tokenRefs: [] }));
	const helloI = encodeHello({ features: 0n, peerId: createIdentity(seed(9), "classic").peerId, manifestHash: mh, tokenRefs: [] }, true);
	await assert.rejects(connect({ host: "127.0.0.1", port }, client, helloI), (e) => isAlligatorError(e, "handshake"));
	await assert.rejects(accepted, (e) => isAlligatorError(e, "handshake"));
	server.close();
});

test("check rejects HELLO_I", async () => {
	const { client, server: opts } = configs();
	const { server, port, accepted } = await listenWith((s) =>
		acceptHello(s, opts, { features: 0n, manifestHash: mh, tokenRefs: [] }, () => {
			throw new Error("no");
		}),
	);
	await assert.rejects(connectHello({ host: "127.0.0.1", port }, client, { features: 0n, manifestHash: mh, tokenRefs: [] }), (e) => isAlligatorError(e, "handshake"));
	await assert.rejects(accepted);
	server.close();
});

test("responder reports too low a level", async () => {
	const { client, server: opts } = configs();
	const { server, port } = await listenWith((s) => accept(s, opts, () => encodeHello({ features: 0n, manifestHash: mh, tokenRefs: [] }, false)));
	await assert.rejects(connectHello({ host: "127.0.0.1", port }, client, { features: 1n, manifestHash: mh, tokenRefs: [] }), (e) => isAlligatorError(e, "connection"));
	server.close();
});
