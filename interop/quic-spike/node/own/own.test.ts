/** Packets, handshake and connections of the trial, over 127.0.0.1. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import { test } from "node:test";
import type { Profile } from "../../../../js/src/identity.ts";
import type { Call, Link } from "../link.ts";
import { receive, type Conn, type Setting } from "./connection.ts";
import { dialOwn, listenOwn, MAX_HALF, PROVE_FROM } from "./endpoint.ts";
import { addRange, covers, type Ranges } from "./ranges.ts";
import { openPacket, packetKeys, sealPacket, wholeCounter } from "./seal.ts";
import { SETTINGS } from "./settings.ts";
import { createIn, takePiece } from "./streams.ts";
import { DATA, INIT, PROVE, putAck, putNumber, putPiece, readFrames, type Frames, type Piece } from "./wire.ts";

const HOST = "127.0.0.1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sends every message back. */
async function back(c: Call): Promise<void> {
	for (let m; (m = await c.recv()); ) await c.send(m);
	await c.closeSend();
}
const quiet = (c: Call) => void back(c).catch(() => {});

async function echo(l: Link, m: Uint8Array): Promise<void> {
	const c = l.open();
	await c.last(m);
	const got = await c.recv();
	assert.ok(got && Buffer.compare(got, m) === 0);
	assert.equal(await c.recv(), undefined);
}

/** A server, somebody in the middle who sees and may change every packet, and a client. */
async function world(o: { profile?: Profile; setting?: Setting; middle?: (p: Buffer, toServer: boolean) => Buffer[]; serve?: (c: Call, fast: (m: Uint8Array) => void) => void }) {
	const s = await listenOwn(HOST, 0, o.profile ?? "classic", o.setting ?? SETTINGS.own, o.serve ?? quiet);
	const [near, far] = [createSocket("udp4"), createSocket("udp4")];
	near.bind(0, HOST);
	far.bind(0, HOST);
	await Promise.all([once(near, "listening"), once(far, "listening")]);
	const seen = { client: 0, toServer: [] as Buffer[], toClient: [] as Buffer[] };
	near.on("message", (m, from) => {
		seen.client = from.port;
		seen.toServer.push(m);
		for (const p of o.middle?.(Buffer.from(m), true) ?? [m]) far.send(p, s.port, HOST);
	});
	far.on("message", (m) => {
		seen.toClient.push(m);
		for (const p of o.middle?.(Buffer.from(m), false) ?? [m]) near.send(p, seen.client, HOST);
	});
	const link = await dialOwn(HOST, near.address().port, o.profile ?? "classic", o.setting ?? SETTINGS.own);
	const close = async () => {
		await link.close();
		await sleep(20);
		s.close();
		near.close();
		far.close();
	};
	return { s, link, seen, near, far, close };
}

test("ranges join, and tell what is there", () => {
	const r: Ranges = [];
	for (const [a, b] of [[5, 6], [1, 2], [3, 4], [2, 3], [9, 12], [4, 5], [0, 1], [7, 10]]) addRange(r, a, b);
	assert.deepEqual(r, [[0, 6], [7, 12]]);
	assert.ok(covers(r, 0, 6) && covers(r, 8, 9) && !covers(r, 5, 8) && !covers(r, 6, 7));
	addRange(r, 6, 7);
	assert.deepEqual(r, [[0, 12]]);
});

test("numbers, pieces and acknowledgments are read as they were written", () => {
	const b = Buffer.alloc(1400);
	for (const n of [0, 63, 64, 16383, 16384, 2 ** 30 - 1, 2 ** 30, 2 ** 40 + 5, Number.MAX_SAFE_INTEGER]) {
		const pieces: Piece[] = [];
		const at = putPiece(b, 0, { id: 7, offset: n, data: Buffer.from("abc"), end: true });
		readFrames(b.subarray(0, at), { piece: (p: Piece) => pieces.push(p) } as unknown as Frames);
		assert.deepEqual([pieces[0].id, pieces[0].offset, String(pieces[0].data), pieces[0].end], [7, n, "abc", true]);
	}
	const got: Ranges = [[0, 1], [5, 100], [102, 103], [40000, 40010]];
	let read: Ranges = [];
	assert.equal(readFrames(b.subarray(0, putAck(b, 0, got, 1.5)), { ack: (r: Ranges) => (read = r) } as unknown as Frames), false);
	assert.deepEqual(read, got);
});

test("frames that are cut off or unknown are refused, never read beyond the packet", () => {
	const b = Buffer.alloc(100);
	const at = putPiece(b, 0, { id: 7, offset: 9, data: Buffer.alloc(20), end: false });
	const nothing = { piece: () => {}, ack: () => {}, maxData: () => {}, maxStream: () => {}, maxStreams: () => {}, datagram: () => {}, close: () => {}, question: () => {}, answer: () => {} };
	for (let n = 1; n < at; n++) assert.throws(() => readFrames(Buffer.from(b.subarray(0, n)), nothing), RangeError);
	assert.throws(() => readFrames(Buffer.of(99), nothing), RangeError);
	let refused = 0;
	for (let i = 0; i < 20_000; i++)
		try {
			readFrames(randomBytes(1 + (i % 60)), nothing);
		} catch (e) {
			assert.ok(e instanceof RangeError, String(e));
			refused++;
		}
	assert.ok(refused > 10_000);
});

test("a packet opens only with its key, unchanged, and its counter is hidden", () => {
	const [k, other] = [packetKeys(randomBytes(32)), packetKeys(randomBytes(32))];
	const cid = randomBytes(8);
	for (const n of [0, 1, 2 ** 32 - 1, 2 ** 32, 2 ** 40]) {
		const p = sealPacket(k, cid, n, Buffer.from("content"));
		assert.equal(p[0], DATA);
		assert.equal(String(openPacket(k, Buffer.from(p), n)!.content), "content");
		assert.equal(openPacket(k, Buffer.from(p), n)!.counter, n);
		assert.equal(openPacket(other, Buffer.from(p), n), undefined);
		for (let i = 0; i < p.length; i++) {
			const q = Buffer.from(p);
			q[i] ^= 1;
			assert.equal(openPacket(k, q, n), undefined, `byte ${i}`);
		}
	}
	const counters = Array.from({ length: 50 }, (_, n) => sealPacket(k, cid, n, Buffer.from("content")).readUInt32BE(9));
	assert.ok(counters.filter((c) => c < 1000).length < 3);
	assert.equal(wholeCounter(2 ** 32 + 5, 2 ** 32 - 1), 2 ** 32 - 1);
	assert.equal(wholeCounter(2 ** 32 - 1, 3), 2 ** 32 + 3);
});

test("a stream takes pieces in any order, twice and overlapping, and refuses what is outside", () => {
	const data = randomBytes(5000);
	const whole = Buffer.concat([Buffer.from([0, 0, 0x13, 0x88]), data]);
	const pieces: Piece[] = [];
	for (let at = 0; at < whole.length; at += 300) pieces.push({ id: 1, offset: at, data: whole.subarray(at, at + 500), end: at + 500 >= whole.length });
	for (let round = 0; round < 20; round++) {
		const s = createIn(1);
		for (const p of [...pieces, ...pieces].toSorted(() => Math.random() - 0.5)) takePiece(s, p);
		assert.equal(s.messages.length, 1);
		assert.ok(Buffer.compare(s.messages[0], data) === 0);
		assert.throws(() => takePiece(s, { id: 1, offset: whole.length, data: Buffer.of(1), end: false }), RangeError);
	}
	assert.throws(() => takePiece(createIn(1), { id: 1, offset: 4 << 20, data: Buffer.of(1), end: false }), RangeError);
});

for (const profile of ["classic", "pq"] as const)
	for (const name in SETTINGS)
		test(`calls over ${profile} with ${name}`, async () => {
			const w = await world({ profile, setting: SETTINGS[name] });
			await Promise.all(Array.from({ length: 100 }, (_, i) => echo(w.link, randomBytes(1 + i * 300))));
			await echo(w.link, randomBytes(1 << 20));
			for (let i = 0; i < 2000; i += 50) await Promise.all(Array.from({ length: 50 }, () => echo(w.link, randomBytes(20)))); // more calls than may be open
			await sleep(100); // the last acknowledgments
			assert.equal(w.link.conn.streams.size, 0);
			assert.equal(w.s.conns()[0].streams.size, 0);
			await w.close();
			assert.equal(w.s.open(), 0);
			for (const p of w.seen.toServer.filter((p) => p[0] === INIT)) assert.equal(p.length, 1200);
		});

for (const [name, profile] of [["own", "classic"], ["own", "pq"], ["ownc", "classic"], ["owne", "classic"], ["ownk0", "classic"], ["ownk1", "classic"]] as const)
	test(`loss, repeated and overtaking packets change nothing that is read: ${name} ${profile}`, async () => {
		let held: Buffer | undefined;
		const middle = (p: Buffer) => {
			const x = Math.random();
			if (x < 0.1) return [];
			if (x < 0.2) return [p, p];
			if (x < 0.3 && !held) {
				held = p;
				return [];
			}
			const out = held ? [p, held] : [p];
			held = undefined;
			return out;
		};
		const w = await world({ profile, middle, setting: SETTINGS[name] });
		await Promise.all(Array.from({ length: 30 }, () => echo(w.link, randomBytes(20_000))));
		await w.close();
	});

test("a connection goes on from a new port, but only when a real packet came from there and was answered", async () => {
	const s = await listenOwn(HOST, 0, "classic", SETTINGS.own, quiet);
	const l = await dialOwn(HOST, s.port, "classic", SETTINGS.own);
	await echo(l, randomBytes(5000));
	// somebody who has seen a packet sends it from elsewhere: no question, nothing changes
	const { packet } = l.numbers as { packet: string };
	assert.equal((await answers((u) => u.send(Buffer.from(packet, "hex"), s.port, HOST), 100)).length, 0);
	await echo(l, randomBytes(5000));
	for (let i = 0; i < 3; i++) {
		const start = performance.now();
		await l.move(HOST);
		await echo(l, randomBytes(5000));
		assert.ok(performance.now() - start < 1000, `${performance.now() - start} ms`);
	}
	await l.close();
	s.close();
});

test("a new packet that somebody holds back and sends from elsewhere moves nothing", async () => {
	let taken: Buffer | undefined;
	let take = false;
	const w = await world({ middle: (p, toServer) => (take && toServer ? ((taken = p), []) : [p]) });
	await echo(w.link, randomBytes(100));
	take = true;
	const running = echo(w.link, randomBytes(100));
	while (!taken) await sleep(1);
	// gets a question, encrypted, that it cannot answer; the data still goes the old way
	const got = await answers((u) => u.send(taken!, w.s.port, HOST), 100); // the newest one
	take = false;
	assert.ok(got.length >= 1 && got.every((p) => p.length < 60), `${got.map((p) => p.length)}`);
	await running;
	await echo(w.link, randomBytes(100));
	await w.close();
});

test("datagrams arrive as they are, and are not repeated", async () => {
	const got: string[] = [];
	const w = await world({
		serve: (c, fast) => {
			for (let i = 0; i < 20; i++) fast(Buffer.from(`item ${i}`));
			quiet(c);
		},
	});
	w.link.onFast!((m) => got.push(String(m)));
	await echo(w.link, randomBytes(10));
	await sleep(50);
	assert.deepEqual(got, Array.from({ length: 20 }, (_, i) => `item ${i}`));
	await w.close();
});

/** Everything that an attacker must not be able to change. */
const state = (c: Conn) => JSON.stringify([c.got, c.floor, c.newest, c.newestAt, c.unacked, c.ackAt, c.heardAt, c.streams.size, c.gotData, c.maxData, c.closed, c.r.path, c.r.base, c.r.sent.length, c.r.largest, c.r.threshold, c.r.control.window(), c.r.control.rate(), c.r.control.state()]);

test("forged and repeated packets with the right number change nothing", async () => {
	const w = await world({});
	await Promise.all(Array.from({ length: 20 }, () => echo(w.link, randomBytes(3000))));
	await sleep(30); // the last acknowledgments
	const { conn } = w.link;
	const before = state(conn);
	const real = w.seen.toClient.filter((p) => p[0] === DATA);
	assert.ok(real.length > 20);
	for (const p of real) assert.equal(receive(conn, Buffer.from(p)), false, "repeated");
	for (const p of real)
		for (const i of [0, 9, 12, 13, 20, p.length - 1]) {
			const q = Buffer.from(p);
			q[i] ^= 0x10;
			assert.equal(receive(conn, q), false, `byte ${i} changed`);
		}
	for (let i = 0; i < 5000; i++) assert.equal(receive(conn, Buffer.concat([real[0].subarray(0, 9), randomBytes(i % 200)])), false);
	// a packet of the other direction, and one of another connection
	const own = w.seen.toServer.filter((p) => p[0] === DATA)[3];
	assert.equal(receive(conn, Buffer.concat([real[0].subarray(0, 9), own.subarray(9)])), false);
	assert.equal(state(conn), before);
	await echo(w.link, randomBytes(3000));
	await w.close();
});

test("the other side is not impressed either, whoever sends", async () => {
	const w = await world({ profile: "pq" });
	await Promise.all(Array.from({ length: 20 }, () => echo(w.link, randomBytes(3000))));
	await sleep(30);
	const [conn] = w.s.conns();
	const before = state(conn);
	const real = w.seen.toServer.filter((p) => p[0] === DATA);
	const got = await answers((u) => {
		const send = (p: Buffer) => u.send(p, w.s.port, HOST);
		for (const p of w.seen.toServer) send(p); // the whole connection once more, with its handshake
		for (const p of real) send(Buffer.concat([p.subarray(0, 9), randomBytes(100)]));
		send(sealPacket(packetKeys(randomBytes(32)), real[0].subarray(1, 9), 1e6, Buffer.of(9))); // "close" with a wrong key
	});
	assert.equal(state(conn), before);
	// only the handshake was answered: its packets begin a new connection that nobody can finish
	assert.ok(got.every((p) => p[0] !== DATA));
	assert.equal(w.s.open(), 1);
	assert.equal(w.s.half(), 1);
	await echo(w.link, randomBytes(3000));
	await w.close();
});

/** What a socket gets back within a short time. */
async function answers(send: (u: Socket) => void, ms = 300): Promise<Buffer[]> {
	const u = createSocket("udp4");
	const got: Buffer[] = [];
	u.on("message", (m) => got.push(m));
	u.bind(0, HOST);
	await once(u, "listening");
	send(u);
	await sleep(ms);
	u.close();
	return got;
}
const init = (cid: Uint8Array, proof: Uint8Array = Buffer.alloc(16), rest = Buffer.of(0, 3, 0, 0, 100)) => Buffer.concat([Buffer.of(INIT), cid, proof, rest], 1200);

test("without a proven address: at most three times as much back, few halves, then a proof first", async () => {
	const w = await world({ profile: "pq" });
	const inits = w.seen.toServer.filter((p) => p[0] === INIT);
	// the handshake of somebody else, from an address that never answers: whole, then again and again
	const got = await answers((u) => {
		for (let i = 0; i < 10; i++) for (const p of inits) u.send(p, w.s.port, HOST);
	}, 500);
	const [sent, back] = [10 * inits.length * 1200, got.reduce((n, p) => n + p.length, 0)];
	assert.ok(back > 0 && back <= 3 * sent, `${back} bytes for ${sent}`);
	const once = await answers((u) => inits.forEach((p) => u.send(p, w.s.port, HOST)), 500);
	assert.ok(once.reduce((n, p) => n + p.length, 0) <= 3 * inits.length * 1200);
	// too small a packet gets nothing
	assert.equal((await answers((u) => u.send(inits[0].subarray(0, 1100), w.s.port, HOST), 50)).length, 0);
	// many beginnings from nowhere
	let proof: Buffer | undefined;
	const cid = randomBytes(8);
	await answers((u) => {
		u.on("message", (m) => {
			if (m[0] !== PROVE || proof || m.compare(cid, 0, 8, 1, 9)) return;
			assert.equal(m.length, 25);
			proof = Buffer.from(m.subarray(9));
			u.send(init(cid, proof), w.s.port, HOST);
			u.send(init(randomBytes(8), proof), w.s.port, HOST); // the proof of another number
		});
		for (let i = 0; i < 2 * MAX_HALF; i++) u.send(init(randomBytes(8)), w.s.port, HOST);
		for (const ms of [50, 100, 150]) setTimeout(() => proof || u.send(init(cid), w.s.port, HOST), ms); // not in the crowd: the socket drops what is too much
	});
	assert.ok(proof);
	assert.equal(w.s.half(), PROVE_FROM + 1);
	// an ordinary caller still comes in, with one more round trip
	const l = await dialOwn(HOST, w.s.port, "pq", SETTINGS.own);
	await echo(l, randomBytes(100));
	await l.close();
	await echo(w.link, randomBytes(100));
	await w.close();
});
