/** A connection after the handshake: puts packets together, takes them apart, and keeps the time. */
import type { Call } from "../link.ts";
import type { Start } from "./control.ts";
import { createRecovery, deadline, hasRoom, nextNumber, onAck, onDeadline, onFull, onIdle, onQuiet, onSent, type Recovery, type Rules, type Sent } from "./loss.ts";
import { addRange, covers, type Ranges } from "./ranges.ts";
import { openPacket, OVERHEAD, sealPacket, type Keys } from "./seal.ts";
import { ALL_WINDOW, allArrived, atEnd, createIn, createOut, hasPiece, mustWait, partArrived, putMessage, splitPart, STREAM_WINDOW, takePart, takePiece, type In, type Out, type Part } from "./streams.ts";
import { BASE_SIZE, LARGE_SIZE, pieceHead, putAck, putAnswer, putClose, putDatagram, putMaxData, putMaxStream, putMaxStreams, putPiece, putPing, putQuestion, readFrames, type Piece } from "./wire.ts";

const IDLE_MS = 30_000;
const KEEP_MS = 10_000;
/** What a late timer may catch up on. */
const CATCH_UP_MS = 2;
/** Calls that may be open at the same time. */
const MAX_CALLS = 1024;
/** Ranges kept against repeated packets; anything older counts as repeated. */
const MAX_RANGES = 1024;
/** Packets that only acknowledge, before one asks for an acknowledgment itself. */
const MAX_QUIET = 20;
/** The smallest piece worth a place in a packet. */
const MIN_PIECE = 32;
/** How often a packet of the larger size is tried. */
const SIZE_TRIES = 3;

type Stream = { id: number; out: Out; in: In };

export type Conn = {
	out: Keys;
	in: Keys;
	/** The number that the other side has chosen. */
	cid: Uint8Array;
	transmit: (packet: Buffer) => void;
	onClosed: () => void;
	serve?: (c: Call, fast: (m: Uint8Array) => void) => void;
	onFast?: (m: Uint8Array) => void;
	/** The other side has answered the question to a new address. */
	onAnswer?: (token: Uint8Array) => void;
	r: Recovery;
	content: Buffer;
	nextSendAt: number;
	/** The next time to send data, with a tick. */
	tickAt: number;
	/** Packets to send in spite of window and rate, after a timeout. */
	probes: number;
	ping: boolean;
	/** Attempts left to find out whether larger packets arrive. */
	sizeTries: number;
	// packets that have arrived
	got: Ranges;
	floor: number;
	newest: number;
	newestAt: number;
	unacked: number;
	ackAt: number;
	/** The other side knows about everything older. */
	ackFrom: number;
	quiet: number;
	heardAt: number;
	// streams
	streams: Map<number, Stream>;
	nextId: number;
	/** Number of streams the other side has opened, may open, and has finished. */
	peer: { opened: number; max: number; done: number };
	maxCalls: number;
	ready: Out[];
	again: Part[];
	fast: Uint8Array[];
	answers: Uint8Array[];
	limits: Set<In>;
	sendMaxData: boolean;
	sendMaxCalls: boolean;
	/** Windows for all streams together. */
	sentData: number;
	maxData: number;
	gotData: number;
	usedData: number;
	ownMaxData: number;
	closed: boolean;
	soon: boolean;
	timer?: NodeJS.Timeout;
	timerAt: number;
};

/** How a connection sends: how fast, and what counts as lost. */
export type Setting = { control: Start; rules: Rules };

export type Options = Pick<Conn, "out" | "in" | "cid" | "transmit" | "onClosed" | "serve"> & { setting: Setting; rtt?: number; caller: boolean };

export function createConnection(o: Options): Conn {
	const now = performance.now();
	const { setting, rtt, caller, ...rest } = o;
	return {
		...rest, r: createRecovery(BASE_SIZE, rtt, setting.control, now, setting.rules), content: Buffer.alloc(LARGE_SIZE), nextSendAt: now, tickAt: now, probes: 0, ping: false, sizeTries: SIZE_TRIES,
		got: [], floor: 0, newest: -1, newestAt: 0, unacked: 0, ackAt: Infinity, ackFrom: 0, quiet: 0, heardAt: now,
		streams: new Map(), nextId: caller ? 1 : 2, peer: { opened: 0, max: MAX_CALLS, done: 0 }, maxCalls: MAX_CALLS,
		ready: [], again: [], fast: [], answers: [], limits: new Set(), sendMaxData: false, sendMaxCalls: false,
		sentData: 0, maxData: ALL_WINDOW, gotData: 0, usedData: 0, ownMaxData: ALL_WINDOW, closed: false, soon: false, timerAt: Infinity,
	};
}

// ---- what a program sees

const messageSize = (m: Uint8Array) => 4 + m.length;

function callOf(c: Conn, s: Stream): Call {
	const write = async (m: Uint8Array | undefined, end: boolean) => {
		if (c.closed) throw new Error("closed");
		if (m) putMessage(s.out, m);
		s.out.ended = end;
		if (!c.ready.includes(s.out)) c.ready.push(s.out);
		pumpSoon(c);
		while (!end && mustWait(s.out)) {
			await new Promise<void>((r) => (s.out.wake = r));
			if (c.closed) throw new Error("closed");
		}
	};
	return {
		send: (m) => write(m, false),
		last: (m) => write(m, true),
		closeSend: () => write(undefined, true),
		recv: async () => {
			for (;;) {
				const m = s.in.messages.shift();
				if (m) {
					read(c, s.in, messageSize(m));
					return m;
				}
				if (atEnd(s.in)) return undefined;
				if (c.closed) throw new Error("closed");
				await new Promise<void>((r) => (s.in.wake = r));
			}
		},
	};
}

export function openCall(c: Conn): Call {
	const id = c.nextId;
	c.nextId += 2;
	return callOf(c, addStream(c, id));
}

export function sendFast(c: Conn, m: Uint8Array): void {
	if (c.closed) return;
	c.fast.push(m);
	pumpSoon(c);
}

/** Waits until everything has arrived, at most half a second, then says goodbye twice. */
export async function closeConnection(c: Conn): Promise<void> {
	const until = performance.now() + 500;
	while (!c.closed && performance.now() < until && [...c.streams.values()].some((s) => s.out.size || s.out.outstanding)) await new Promise((r) => setTimeout(r, 1));
	if (c.closed) return;
	const length = putClose(c.content, 0);
	for (let i = 0; i < 2; i++) seal(c, length);
	endConnection(c);
}

export function endConnection(c: Conn): void {
	if (c.closed) return;
	c.closed = true;
	clearTimeout(c.timer);
	for (const s of c.streams.values()) {
		s.out.wake?.();
		s.in.wake?.();
	}
	c.onClosed();
}

// ---- streams

function addStream(c: Conn, id: number): Stream {
	const s = { id, out: createOut(id), in: createIn(id) };
	c.streams.set(id, s);
	return s;
}

/** The stream of a piece; undefined when it is finished. Opens it, and those before it. */
function streamOf(c: Conn, id: number): Stream | undefined {
	const known = c.streams.get(id);
	if (known) return known;
	if (id % 2 === c.nextId % 2) {
		if (id >= c.nextId) throw new RangeError("stream that was never opened");
		return undefined;
	}
	const index = Math.ceil(id / 2);
	if (index > c.peer.max || !c.serve || id < 1) throw new RangeError("too many streams");
	while (c.peer.opened < index) {
		c.peer.opened++;
		const s = addStream(c, 2 * c.peer.opened - (id % 2));
		c.serve(callOf(c, s), (m) => sendFast(c, m));
	}
	return c.streams.get(id);
}

function finish(c: Conn, id: number): void {
	const s = c.streams.get(id);
	if (!s || !allArrived(s.out) || !atEnd(s.in)) return;
	c.streams.delete(id);
	c.limits.delete(s.in);
	if (id % 2 === c.nextId % 2) return;
	c.peer.done++;
	if (c.peer.max - c.peer.opened < MAX_CALLS / 2 && c.peer.done + MAX_CALLS > c.peer.max) {
		c.peer.max = c.peer.done + MAX_CALLS;
		c.sendMaxCalls = true;
	}
}

/** A message was read: the other side may send as much again. */
function read(c: Conn, s: In, size: number): void {
	s.consumed += size;
	c.usedData += size;
	if (s.end === Infinity && s.max - s.consumed < STREAM_WINDOW / 2) {
		s.max = s.consumed + STREAM_WINDOW;
		c.limits.add(s);
		pumpSoon(c);
	}
	if (c.ownMaxData - c.usedData < ALL_WINDOW / 2) {
		c.ownMaxData = c.usedData + ALL_WINDOW;
		c.sendMaxData = true;
		pumpSoon(c);
	}
}

// ---- receiving

/** Gives false when somebody else made the packet or it came before: then nothing has changed. */
export function receive(c: Conn, packet: Buffer): boolean {
	const o = openPacket(c.in, packet, c.newest + 1);
	if (!o || o.counter < c.floor || covers(c.got, o.counter, o.counter + 1)) return false;
	if (c.closed) return true;
	const now = performance.now();
	const n = o.counter;
	c.heardAt = now;
	addRange(c.got, n, n + 1);
	if (c.got.length > MAX_RANGES) {
		c.got.shift();
		c.floor = c.got[0][0];
	}
	const inOrder = n === c.newest + 1;
	if (n > c.newest) [c.newest, c.newestAt] = [n, now];
	c.ackFrom = Math.min(c.ackFrom, n); // late: to be named again
	let bye = false;
	try {
		const asks = readFrames(o.content, {
			ack: (ranges) => onAcknowledged(c, ranges, now),
			piece: (p) => onPiece(c, p),
			maxData: (max) => (c.maxData = Math.max(c.maxData, max)),
			maxStream: (id, max) => {
				const s = c.streams.get(id)?.out;
				if (!s || max <= s.max) return;
				s.max = max;
				if (hasPiece(s) && !c.ready.includes(s)) c.ready.push(s);
			},
			maxStreams: (max) => (c.maxCalls = Math.max(c.maxCalls, max)),
			datagram: (m) => c.onFast?.(m),
			close: () => (bye = true),
			question: (token) => c.answers.push(token),
			answer: (token) => c.onAnswer?.(token),
		});
		if (asks) {
			c.unacked++;
			c.ackAt = Math.min(c.ackAt, c.unacked >= 2 || !inOrder ? now : now + c.r.rules.ackDelay);
		}
	} catch {
		bye = true; // only the other side itself can have sent this
	}
	if (bye) endConnection(c);
	else pumpSoon(c);
	return true;
}

function onPiece(c: Conn, p: Piece): void {
	const s = streamOf(c, p.id);
	if (!s) return;
	c.gotData += takePiece(s.in, p);
	if (c.gotData > c.ownMaxData) throw new RangeError("more data than allowed");
	if (atEnd(s.in)) finish(c, p.id);
}

function onAcknowledged(c: Conn, ranges: Ranges, now: number): void {
	const { arrived, lost } = onAck(c.r, ranges, now);
	if (arrived.length && c.sizeTries === SIZE_TRIES) trySize(c);
	for (const p of arrived) {
		for (const x of p.parts) {
			partArrived(x);
			finish(c, x.id); // with any piece: the end may have arrived before it
		}
		if (p.probe) [c.r.path.mss, c.sizeTries] = [LARGE_SIZE, 0];
		c.ackFrom = Math.max(c.ackFrom, p.ackTo + 1);
	}
	sendAgain(c, lost);
}

function sendAgain(c: Conn, lost: Sent[]): void {
	for (const p of lost) {
		for (const x of p.parts)
			if (!x.done && !x.queued) {
				x.queued = true;
				c.again.push(x);
			}
		for (const f of p.again) f();
	}
}

// ---- sending

/** In the next turn of the event loop: what happens in this one goes out together. */
export function pumpSoon(c: Conn): void {
	if (c.soon || c.closed) return;
	c.soon = true;
	setImmediate(() => {
		c.soon = false;
		pump(c, false);
	});
}

/** The next stream that may send now, moved to the front. */
function nextOut(c: Conn): Out | undefined {
	while (c.ready.length && !hasPiece(c.ready[0])) c.ready.shift();
	const first = c.ready[0];
	if (!first || mayOpen(c, first) && (!first.size || c.sentData < c.maxData)) return first;
	const i = c.ready.findIndex((s) => hasPiece(s) && mayOpen(c, s) && (!s.size || c.sentData < c.maxData));
	if (i > 0) c.ready.unshift(...c.ready.splice(i, 1));
	return i < 0 ? undefined : c.ready[0];
}
const mayOpen = (c: Conn, s: Out) => s.id % 2 !== c.nextId % 2 || Math.ceil(s.id / 2) <= c.maxCalls;

function wants(c: Conn): boolean {
	while (c.again.length && c.again[0].done) c.again.shift();
	return c.again.length > 0 || c.ping || c.fast.length > 0 || c.limits.size > 0 || c.sendMaxData || c.sendMaxCalls || nextOut(c) !== undefined;
}

function pump(c: Conn, ticks: boolean): void {
	if (c.closed) return;
	const { r } = c;
	while (!r.rules.tick || ticks) {
		if (c.probes > 0) {
			c.probes--;
			if (!wants(c)) c.ping = true;
		} else {
			if (!wants(c)) {
				if (hasRoom(r)) onIdle(r);
				break;
			}
			if (!hasRoom(r)) {
				onFull(r);
				break;
			}
			if (c.nextSendAt > performance.now()) break;
		}
		sendPacket(c, performance.now(), false);
	}
	const now = performance.now();
	if (c.ackAt <= now || c.answers.length) sendPacket(c, now, true);
	arm(c, now);
}

function sendPacket(c: Conn, now: number, onlyAck: boolean): void {
	const { r, content: b } = c;
	const room = r.path.mss - OVERHEAD;
	const parts: Part[] = [];
	const again: Array<() => void> = [];
	let [at, ackTo, asks] = [0, -1, false];
	if (c.unacked) {
		let first = c.got.length - 1;
		while (first > 0 && c.got[first - 1][1] > c.ackFrom) first--;
		at = putAck(b, at, first ? c.got.slice(first) : c.got, now - c.newestAt);
		[ackTo, c.unacked, c.ackAt] = [c.newest, 0, Infinity];
	}
	while (c.answers.length && at + 1 + c.answers[0].length <= room) at = putAnswer(b, at, c.answers.shift()!);
	if (onlyAck && ++c.quiet > MAX_QUIET) c.ping = true;
	if (c.ping) {
		at = putPing(b, at);
		[c.ping, c.quiet, asks] = [false, 0, true];
	}
	if (!onlyAck) {
		const before = at;
		at = putLimits(c, b, at, again);
		while (c.fast.length && at + 3 + c.fast[0].length <= room) at = putDatagram(b, at, c.fast.shift()!);
		if (c.fast.length && c.fast[0].length + 100 > room) c.fast.shift(); // never fits
		while (c.again.length) {
			let p = c.again.shift()!;
			if (p.done) continue;
			const left = room - at - pieceHead(p.id, p.offset);
			if (left < Math.min(MIN_PIECE, p.data.length)) {
				c.again.unshift(p);
				break;
			}
			p.queued = false;
			if (p.data.length > left) {
				const [now, later] = splitPart(p, left);
				later.queued = true;
				c.again.unshift(later);
				p = now;
			}
			at = putPiece(b, at, p);
			parts.push(p);
		}
		for (let s = nextOut(c); s; s = nextOut(c)) {
			const left = room - at - pieceHead(s.id, s.offset);
			if (left < Math.min(MIN_PIECE, s.size)) {
				c.ready.push(c.ready.shift()!); // the others next time
				break;
			}
			const p = takePart(s, Math.min(left, c.maxData - c.sentData));
			c.sentData += p.data.length;
			at = putPiece(b, at, p);
			parts.push(p);
		}
		asks ||= at > before;
	}
	if (!at) return;
	if (asks) sendAsking(c, at, now, { parts, again, ackTo, probe: false });
	else {
		seal(c, at);
		onQuiet(r);
	}
}

function putLimits(c: Conn, b: Buffer, at: number, again: Array<() => void>): number {
	if (c.sendMaxData) {
		at = putMaxData(b, at, c.ownMaxData);
		c.sendMaxData = false;
		again.push(() => (c.sendMaxData = true));
	}
	if (c.sendMaxCalls) {
		at = putMaxStreams(b, at, c.peer.max);
		c.sendMaxCalls = false;
		again.push(() => (c.sendMaxCalls = true));
	}
	for (const s of c.limits) {
		if (at > 400) break;
		at = putMaxStream(b, at, s.id, s.max);
		c.limits.delete(s);
		again.push(() => s.end === Infinity && c.limits.add(s));
	}
	return at;
}

function seal(c: Conn, length: number): number {
	const packet = sealPacket(c.out, c.cid, nextNumber(c.r), c.content.subarray(0, length));
	c.transmit(packet);
	return packet.length;
}

/** A packet that has to be acknowledged: counts for window and rate. */
function sendAsking(c: Conn, length: number, now: number, more: Pick<Sent, "parts" | "probe" | "ackTo" | "again">): void {
	const size = seal(c, length);
	onSent(c.r, size, now, more);
	c.nextSendAt = Math.max(c.nextSendAt, now - CATCH_UP_MS) + size / c.r.control.rate();
}

/** Asks a new address, with a packet that counts for nothing, whether the other side is there. */
export function ask(c: Conn, token: Uint8Array, transmit: (p: Buffer) => void): number {
	const packet = sealPacket(c.out, c.cid, nextNumber(c.r), c.content.subarray(0, putQuestion(c.content, 0, token)));
	onQuiet(c.r);
	transmit(packet);
	return packet.length;
}

/** Asks with a packet of the larger size whether the path carries it. */
function trySize(c: Conn): void {
	if (c.closed || c.sizeTries <= 0) return;
	c.sizeTries--;
	const length = LARGE_SIZE - OVERHEAD;
	c.content.fill(0, 0, length);
	putPing(c.content, 0);
	sendAsking(c, length, performance.now(), { parts: [], again: [() => trySize(c)], ackTo: -1, probe: true });
	arm(c, performance.now());
}

// ---- time

function arm(c: Conn, now: number): void {
	if (c.closed) return;
	let at = Math.min(c.ackAt, deadline(c.r), c.heardAt + IDLE_MS, Math.max(c.heardAt, c.r.lastAt) + KEEP_MS);
	const { tick } = c.r.rules;
	if (hasRoom(c.r) && wants(c)) {
		if (tick && c.tickAt <= now) c.tickAt += tick * (Math.floor((now - c.tickAt) / tick) + 1);
		at = Math.min(at, tick ? c.tickAt : c.nextSendAt);
	}
	if (c.timer && c.timerAt <= at) return; // comes earlier and looks again
	clearTimeout(c.timer);
	c.timerAt = at;
	c.timer = setTimeout(() => onTimer(c), Math.max(1, Math.ceil(at - now)));
}

function onTimer(c: Conn): void {
	c.timer = undefined;
	c.timerAt = Infinity;
	const now = performance.now();
	if (now >= c.heardAt + IDLE_MS) return endConnection(c);
	if (now >= Math.max(c.heardAt, c.r.lastAt) + KEEP_MS) c.ping = true;
	if (now >= deadline(c.r)) {
		const { lost, oldest } = onDeadline(c.r, now);
		sendAgain(c, oldest ? [{ ...oldest, again: [] }] : lost);
		if (!lost.length && !c.r.rules.each) c.probes = 2;
	}
	pump(c, now >= c.tickAt - 1); // a timer may be a little early
}
