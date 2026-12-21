import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { test } from "node:test";
import { equalBytes } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, peerIdX25519 } from "./identity.ts";
import type { HandshakeConfig } from "./noise.ts";
import { accept, connect, MAX_PLAINTEXT, recv, send, type AcceptOptions, type Respond, type SecureConn } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

function configs(): { client: HandshakeConfig; server: AcceptOptions } {
	return {
		client: { profile: "classic", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "classic").peerId },
		server: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 },
	};
}

async function listen(opts: AcceptOptions, respond: Respond): Promise<{ server: Server; port: number; accepted: Promise<SecureConn> }> {
	let resolve!: (c: SecureConn) => void, reject!: (e: unknown) => void;
	const accepted = new Promise<SecureConn>((a, b) => ((resolve = a), (reject = b)));
	accepted.catch(() => {});
	const server = createServer((socket) => accept(socket, opts, respond).then(resolve, reject));
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { server, port: (server.address() as { port: number }).port, accepted };
}

test("handshake and messages up to 65519 bytes", async () => {
	const { client, server: opts } = configs();
	let helloI: Uint8Array = new Uint8Array(0);
	const { server, port, accepted } = await listen(opts, (h) => ((helloI = h), enc("hello-r")));
	const { conn: c, hello } = await connect({ host: "127.0.0.1", port }, client, enc("hello-i"));
	const s = await accepted;
	assert.equal(dec(helloI), "hello-i");
	assert.equal(dec(hello), "hello-r");
	assert.ok(equalBytes(s.remoteStatic, peerIdX25519(createIdentity(seed(1), "classic").peerId)));
	for (const n of [0, 1, 1000, MAX_PLAINTEXT]) {
		const msg = new Uint8Array(n).fill(n & 0xff);
		for (const [a, b] of [[c, s], [s, c]] as const) {
			send(a, msg);
			assert.ok(equalBytes(await recv(b), msg), `${n} bytes`);
		}
	}
	assert.throws(() => send(c, new Uint8Array(MAX_PLAINTEXT + 1)), (e) => isAlligatorError(e, "message-too-large"));
	c.socket.destroy();
	s.socket.destroy();
	server.close();
});

test("MAC error closes the connection", async () => {
	const { client, server: opts } = configs();
	const { server, port, accepted } = await listen(opts, () => enc("ok"));
	const { conn: c } = await connect({ host: "127.0.0.1", port }, client, enc("x"));
	const s = await accepted;
	c.socket.write(Uint8Array.of(0, 40, ...new Uint8Array(40).fill(7)));
	await assert.rejects(recv(s), (e) => isAlligatorError(e, "connection"));
	await assert.rejects(recv(c), (e) => isAlligatorError(e, "closed"));
	server.close();
});

test("length 0 is a connection error", async () => {
	const { client, server: opts } = configs();
	const { server, port, accepted } = await listen(opts, () => enc("ok"));
	const { conn: c } = await connect({ host: "127.0.0.1", port }, client, enc("x"));
	const s = await accepted;
	c.socket.write(Uint8Array.of(0, 0));
	await assert.rejects(recv(s), (e) => isAlligatorError(e));
	c.socket.destroy();
	server.close();
});

test("wrong appKey fails silently", async () => {
	const { client, server: opts } = configs();
	const { server, port, accepted } = await listen(opts, () => enc("ok"));
	await assert.rejects(connect({ host: "127.0.0.1", port }, { ...client, appKey: "wrong" }, enc("x")), (e) => isAlligatorError(e, "handshake"));
	await assert.rejects(accepted, (e) => isAlligatorError(e, "handshake"));
	server.close();
});

test("rejection by the responder", async () => {
	const { client, server: opts } = configs();
	const { server, port, accepted } = await listen(opts, () => {
		throw new Error("no");
	});
	await assert.rejects(connect({ host: "127.0.0.1", port }, client, enc("x")), (e) => isAlligatorError(e, "handshake"));
	await assert.rejects(accepted);
	server.close();
});

test("handshake timeout", async () => {
	const { server: opts } = configs();
	const { server, port, accepted } = await listen({ ...opts, timeoutMs: 200 }, () => enc("ok"));
	const { connect: raw } = await import("node:net");
	const sock = raw({ host: "127.0.0.1", port });
	await assert.rejects(accepted, (e) => isAlligatorError(e, "handshake"));
	sock.destroy();
	server.close();
});
