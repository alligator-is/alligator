/**
 * Streams of a connection: one for each call, with offset and end. What was sent stays in the
 * record of its packet until it has arrived, so there is no second buffer. A message in a stream
 * is its length (4) and its bytes; the packets around it are encrypted.
 */
import type { Piece } from "./wire.ts";

/** How much the other side may send before something is read: of a stream, of all together. */
export const [STREAM_WINDOW, ALL_WINDOW] = [4 << 20, 8 << 20];
/** Data that waits to be sent, before a writer has to wait. */
const BACKLOG = 256 << 10;
const MAX_MESSAGE = 1 << 20;
const EMPTY = new Uint8Array();

export type Out = {
	id: number;
	unsent: Uint8Array[];
	/** Bytes of the first chunk that are sent already. */
	head: number;
	size: number;
	offset: number;
	max: number;
	/** The end is wanted, and it is sent. */
	ended: boolean;
	endSent: boolean;
	/** Pieces on their way, or waiting to be sent again. */
	outstanding: number;
	wake?: () => void;
};

/** A piece on its way. `done`: it has arrived. `queued`: it waits to be sent again.
 * `tries`: so often its waiting time was over. */
export type Part = Piece & { s: Out; done: boolean; queued: boolean; tries: number };

export type In = {
	id: number;
	/** Pieces that came before their turn, by offset. */
	later: Piece[];
	next: number;
	/** Highest byte so far, for the window of the connection. */
	highest: number;
	end: number;
	max: number;
	consumed: number;
	/** In order, but not yet a whole message. */
	chunks: Uint8Array[];
	have: number;
	messages: Uint8Array[];
	wake?: () => void;
};

export const createOut = (id: number): Out => ({ id, unsent: [], head: 0, size: 0, offset: 0, max: STREAM_WINDOW, ended: false, endSent: false, outstanding: 0 });
export const createIn = (id: number): In => ({ id, later: [], next: 0, highest: 0, end: Infinity, max: STREAM_WINDOW, consumed: 0, chunks: [], have: 0, messages: [] });

// ---- sending

export function putMessage(s: Out, m: Uint8Array): void {
	const b = Buffer.allocUnsafe(4 + m.length);
	b.writeUInt32BE(m.length);
	b.set(m, 4);
	s.unsent.push(b);
	s.size += b.length;
}

export const mustWait = (s: Out) => s.size >= BACKLOG;
/** Something to send, as far as the stream itself allows it. */
export const hasPiece = (s: Out) => (s.size ? s.offset < s.max : s.ended && !s.endSent);
export const allArrived = (s: Out) => s.endSent && s.outstanding === 0;

/** The next piece of at most `room` bytes; the caller has asked hasPiece. */
export function takePart(s: Out, room: number): Part {
	const chunk = s.unsent[0] ?? EMPTY;
	const data = chunk.subarray(s.head, s.head + Math.min(room, s.max - s.offset));
	s.head += data.length;
	if (s.head === chunk.length) {
		s.unsent.shift();
		s.head = 0;
	}
	const before = s.size;
	s.size -= data.length;
	const p: Part = { s, id: s.id, offset: s.offset, data, end: s.ended && !s.size, done: false, queued: false, tries: 0 };
	s.offset += data.length;
	s.endSent = p.end;
	s.outstanding++;
	if (before >= BACKLOG / 2 && s.size < BACKLOG / 2) s.wake?.();
	return p;
}

/** Two pieces instead of one that no longer fits into a packet. */
export function splitPart(p: Part, room: number): [Part, Part] {
	p.done = true;
	p.s.outstanding++;
	return [
		{ ...p, done: false, data: p.data.subarray(0, room), end: false },
		{ ...p, done: false, data: p.data.subarray(room), offset: p.offset + room },
	];
}

export function partArrived(p: Part): void {
	if (p.done) return;
	p.done = true;
	p.s.outstanding--;
}

// ---- receiving

/** Takes a piece; gives how many bytes it adds to the window of the connection. */
export function takePiece(s: In, p: Piece): number {
	const to = p.offset + p.data.length;
	if (to > s.max || to > s.end || (p.end && to < s.highest)) throw new RangeError("piece outside of its stream");
	if (p.end) s.end = to;
	const added = Math.max(0, to - s.highest);
	s.highest += added;
	if (to > s.next || (p.end && to === s.next)) {
		if (p.offset <= s.next) append(s, p);
		else keep(s, p);
		while (s.later.length && s.later[0].offset <= s.next) append(s, s.later.shift()!);
	}
	if (s.messages.length || atEnd(s)) s.wake?.();
	return added;
}

/** Sorted by offset; most pieces belong at the end. */
function keep(s: In, p: Piece): void {
	let i = s.later.length;
	while (i > 0 && s.later[i - 1].offset > p.offset) i--;
	const before = s.later[i - 1];
	if (before && before.offset + before.data.length >= p.offset + p.data.length) return;
	s.later.splice(i, 0, p);
}

function append(s: In, p: Piece): void {
	const data = p.data.subarray(s.next - p.offset);
	if (!data.length) return;
	s.next += data.length;
	s.chunks.push(data);
	s.have += data.length;
	for (let m = message(s); m; m = message(s)) s.messages.push(m);
}

function message(s: In): Uint8Array | undefined {
	if (s.have < 4) return undefined;
	if (s.chunks[0].length < 4) s.chunks = [Buffer.concat(s.chunks)];
	const first = s.chunks[0];
	const size = ((first[0] << 24) | (first[1] << 16) | (first[2] << 8) | first[3]) >>> 0;
	if (size > MAX_MESSAGE) throw new RangeError("message too large");
	if (s.have < 4 + size) return undefined;
	const all = first.length >= 4 + size ? first : Buffer.concat(s.chunks);
	s.chunks = all === first ? s.chunks.slice(1) : [];
	if (all.length > 4 + size) s.chunks.unshift(all.subarray(4 + size));
	s.have -= 4 + size;
	return all.subarray(4, 4 + size);
}

export const atEnd = (s: In) => s.next === s.end;
