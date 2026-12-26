// Bytes that arrive in pieces (bytes.ts): what is kept, and that small pieces cost no more than large ones.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { dropBytes, newByteQueue, peekBytes, pushBytes, queuedBytes } from "./bytes.ts";
import { createFrameReader, readFrame } from "./transport.ts";
import { createWsParser, encodeWsFrame } from "./websocket.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const heap = () => {
	gc();
	return process.memoryUsage().heapUsed + process.memoryUsage().arrayBuffers;
};
/** A masked frame without payload: the first one of a message, a part in the middle or the last one. */
const empty = (b0: number, n: number) => Buffer.concat(Array.from({ length: n }, () => Buffer.from([b0, 0x80, 1, 2, 3, 4])));

test("byte queue: appends, removes, and a piece of somebody else stays as it is", () => {
	const q = newByteQueue();
	const first = Uint8Array.of(1, 2, 3);
	pushBytes(q, first);
	pushBytes(q, new Uint8Array(0));
	assert.equal(peekBytes(q).buffer, first.buffer, "a single piece is not copied");
	dropBytes(q, 2);
	pushBytes(q, Uint8Array.of(4, 5));
	assert.deepEqual([...peekBytes(q)], [3, 4, 5]);
	assert.deepEqual([...first], [1, 2, 3]);
	dropBytes(q, 3);
	assert.deepEqual([queuedBytes(q), q.buf.length], [0, 0], "an empty queue holds no memory");
	// against a plain list, with pieces of many sizes
	let plain: number[] = [];
	for (let i = 0; i < 3000; i++) {
		const piece = Uint8Array.from({ length: (i * 7) % 23 }, (_, k) => (i + k) & 0xff);
		pushBytes(q, piece);
		plain.push(...piece);
		const n = Math.min(plain.length, (i * 5) % 29);
		dropBytes(q, n);
		plain = plain.slice(n);
		assert.equal(queuedBytes(q), plain.length);
		if (i % 100 === 0) assert.deepEqual([...peekBytes(q)], plain);
	}
});

test("WebSocket: parts of a message without bytes cost no memory (IN1)", () => {
	const got: Uint8Array[] = [];
	const feed = createWsParser(true, { message: (m) => got.push(m), ping: () => {}, pong: () => {}, close: () => {} });
	feed(empty(0x02, 1));
	const chunk = empty(0x00, 10_000);
	feed(chunk);
	const before = heap();
	for (let i = 0; i < 50; i++) feed(chunk);
	assert.ok(heap() - before < 2e6, "500,000 parts must leave nothing behind");
	feed(encodeWsFrame(0, Uint8Array.of(7, 8), true));
	assert.deepEqual(got.map((m) => [...m]), [[7, 8]]);
	// a message of nothing but such parts stays an error
	feed(empty(0x02, 1));
	assert.throws(() => feed(empty(0x80, 1)));
});

test("a message in pieces of one byte arrives, without copying it again for each (IN11)", async () => {
	const body = Uint8Array.from({ length: 65535 }, (_, i) => (i * 31) & 0xff);
	const start = performance.now();
	const socket = Object.assign(new EventEmitter(), { isPaused: () => false, pause: () => {}, resume: () => {} });
	const reader = createFrameReader(socket as unknown as Socket);
	for (const b of Uint8Array.of(0xff, 0xff, ...body)) socket.emit("data", Uint8Array.of(b));
	assert.deepEqual(await readFrame(reader), body);
	const got: Uint8Array[] = [];
	const feed = createWsParser(true, { message: (m) => got.push(m), ping: () => {}, pong: () => {}, close: () => {} });
	for (const b of encodeWsFrame(2, body, true)) feed(Buffer.of(b));
	assert.equal(got.length, 1);
	assert.deepEqual(new Uint8Array(got[0]!), body);
	// copied each time it was more than 4 GB and over two seconds
	assert.ok(performance.now() - start < 1000);
});
