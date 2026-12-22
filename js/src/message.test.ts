import assert from "node:assert/strict";
import type { Socket } from "node:net";
import { test } from "node:test";
import { HASH_SIZE } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { messageSocket, type MessageEvents, type MessageLink } from "./message.ts";
import type { HandshakeConfig } from "./noise.ts";
import { acceptHello, close, connectHello, MAX_PLAINTEXT, recv, send, type AcceptOptions } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const mh = new Uint8Array(HASH_SIZE);
const local = { features: 0n, manifestHash: mh, tokenRefs: [] };

/** One end of an in-memory message transport with a log of what passed. */
type End = { ev?: MessageEvents; queue: Uint8Array[]; paused: boolean; ended: boolean; sent: number[]; pauses: number; destroyed: boolean };

/** Two connected in-memory message transports; messages arrive in a later task like on a network. */
function linkPair(): { a: (ev: MessageEvents) => MessageLink; b: (ev: MessageEvents) => MessageLink; ends: [End, End] } {
	const end = (): End => ({ queue: [], paused: false, ended: false, sent: [], pauses: 0, destroyed: false });
	const ends: [End, End] = [end(), end()];
	const flush = (e: End) => {
		while (!e.paused && e.queue.length) e.ev!.message(e.queue.shift()!);
		if (!e.queue.length && e.ended) e.ev!.end();
	};
	const make = (me: End, other: End) => (ev: MessageEvents): MessageLink => {
		me.ev = ev;
		return {
			send: (m) => {
				me.sent.push(m.length);
				other.queue.push(m);
				setImmediate(() => flush(other));
			},
			end: () => {
				other.ended = true;
				setImmediate(() => flush(other));
			},
			destroy: () => {
				if (me.destroyed) return;
				me.destroyed = true;
				setImmediate(() => other.ev?.error(new Error("closed")));
			},
			pause: () => {
				me.paused = true;
				me.pauses++;
			},
			resume: () => {
				me.paused = false;
				setImmediate(() => flush(me));
			},
		};
	};
	return { a: make(ends[0], ends[1]), b: make(ends[1], ends[0]), ends };
}

/**
 * Waits at most `max` turns of the event loop until `ok` holds; counts turns, not time. The
 * transport above delivers in `setImmediate`, but a timer can fire first: it starts counting
 * at once, while the rest of the current phase may still run long under load (PLANUNG OF1).
 */
async function turns(ok: () => boolean, max = 100): Promise<boolean> {
	for (let i = 0; i < max && !ok(); i++) await new Promise((r) => setImmediate(r));
	return ok();
}

function configs(): { client: HandshakeConfig; server: AcceptOptions } {
	return {
		client: { profile: "pq", appKey: "test", seed: seed(1), remote: createIdentity(seed(2), "pq").peerId },
		server: { handshake: { profile: "pq", appKey: "test", seed: seed(2) }, failureDelayMs: 0 },
	};
}

/** Handshake with HELLOs over a new in-memory message transport (pq: fetching the static key first). */
async function pair() {
	const { client, server } = configs();
	let ends: [End, End] | undefined;
	const accepted: Promise<unknown>[] = [];
	let last: Promise<import("./transport.ts").SecureConn> | undefined;
	const c = await connectHello(
		{
			open: () => {
				const p = linkPair();
				ends = p.ends;
				last = acceptHello(messageSocket(p.b), server, local);
				accepted.push(last.catch(() => {}));
				return messageSocket(p.a, { remoteAddress: "192.0.2.1", remotePort: 443, remoteFamily: "IPv4" });
			},
		},
		client,
		local,
	);
	return { c, s: await last!, ends: ends! };
}

test("handshake and messages over a message transport, one message per Noise message", async () => {
	const { c, s, ends } = await pair();
	assert.equal(c.socket.remoteAddress, "192.0.2.1");
	assert.equal(c.socket.remotePort, 443);
	send(c, Uint8Array.of(1, 2, 3));
	assert.deepEqual(await recv(s), Uint8Array.of(1, 2, 3));
	send(s, new Uint8Array(MAX_PLAINTEXT).fill(9));
	assert.equal((await recv(c)).length, MAX_PLAINTEXT);
	// no length prefix on the wire: handshake message 1, then 3 + 16 bytes
	assert.equal(ends[0].sent.at(-1), 3 + 16);
	assert.equal(ends[1].sent.at(-1), 65535);
	c.socket.destroy();
	s.socket.destroy();
});

test("half-close: the other side gets the end and can still send", async () => {
	const { c, s } = await pair();
	close(c);
	await assert.rejects(recv(s), /closed/);
	send(s, Uint8Array.of(7));
	assert.deepEqual(await recv(c), Uint8Array.of(7));
	s.socket.destroy();
	c.socket.destroy();
});

test("empty or too large message and hard end close the connection", async () => {
	for (const bad of [new Uint8Array(0), new Uint8Array(65536)]) {
		const { c, s, ends } = await pair();
		ends[1].ev!.message(bad);
		await assert.rejects(recv(s));
		assert.ok(ends[1].destroyed, "transport closed");
		c.socket.destroy();
	}
	const { c, s } = await pair();
	c.socket.destroy();
	await assert.rejects(recv(s));
});

test("backpressure: the transport is paused while nobody reads", async () => {
	const p = linkPair();
	const sa: Socket = messageSocket(p.a);
	const sb: Socket = messageSocket(p.b);
	sb.pause();
	for (let i = 0; i < 64; i++) sa.write(Uint8Array.of(0xff, 0xff, ...new Uint8Array(65535)));
	// in turns of the event loop, not in ms: this test may start in the check phase (the
	// previous one ends through the transport's setImmediate), then its deliveries come only in
	// the next one, and a timer set here could fire before them once the 63 queued writes run long
	assert.ok(await turns(() => p.ends[1].pauses > 0), "paused");
	assert.ok(p.ends[1].queue.length > 0, "messages wait in the transport");
	let got = 0;
	sb.on("data", (b: Buffer) => (got += b.length));
	sb.resume();
	await turns(() => got >= 64 * 65537);
	assert.equal(got, 64 * 65537);
	sa.destroy();
	sb.destroy();
});

test("messages split across writes and several messages in one write", async () => {
	const p = linkPair();
	const sa = messageSocket(p.a);
	const sb = messageSocket(p.b);
	sa.write(Uint8Array.of(0, 3, 1));
	sa.write(Uint8Array.of(2, 3, 0, 1, 4, 0));
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(p.ends[0].sent, [3, 1]);
	sa.write(Uint8Array.of(2, 5, 6));
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(p.ends[0].sent, [3, 1, 2]);
	sb.destroy();
	sa.destroy();
});
