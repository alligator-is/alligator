/**
 * Packets and frames of the trial for a protocol of our own over UDP (PLANUNG QU5). Numbers are
 * written as in QUIC (RFC 9000 16): 1, 2, 4 or 8 bytes, the first two bits say how many.
 *
 * The first byte of every packet begins with the bits 10: the DHT has 00, QUIC 01 and 11.
 */
import type { Ranges } from "./ranges.ts";

/** Kinds of packets: the handshake in parts, "first prove your address", which parts are there, data. */
export const [INIT, REPLY, PROVE, HAVE, DATA] = [0x81, 0x82, 0x83, 0x84, 0x85];
export const CID = 8;
/** Size that every path has to carry, and the one that is tried afterwards (1500 minus IPv6 and UDP). */
export const [BASE_SIZE, LARGE_SIZE] = [1200, 1452];

const [PAD, PING, ACK, STREAM, STREAM_END, MAX_DATA, MAX_STREAM, MAX_STREAMS, DATAGRAM, CLOSE, QUESTION, ANSWER] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
/** Older ranges were in earlier acknowledgments. */
const MAX_RANGES = 64;

/** A piece of a stream. */
export type Piece = { id: number; offset: number; data: Uint8Array; end: boolean };

export function putNumber(b: Buffer, at: number, n: number): number {
	if (n < 0x40) return b.writeUInt8(n, at);
	if (n < 0x4000) return b.writeUInt16BE(n | 0x4000, at);
	if (n < 0x4000_0000) return b.writeUInt32BE((n | 0x8000_0000) >>> 0, at);
	b.writeUInt32BE((Math.floor(n / 2 ** 32) | 0xc000_0000) >>> 0, at);
	return b.writeUInt32BE(n >>> 0, at + 4);
}

/** Bytes that a number takes. */
export const numberSize = (n: number) => (n < 0x40 ? 1 : n < 0x4000 ? 2 : n < 0x4000_0000 ? 4 : 8);

type Reader = { b: Buffer; at: number };

function number(r: Reader): number {
	const { b, at } = r;
	const kind = b[at] >> 6; // beyond the end: undefined >> 6 is 0, and the read below throws
	r.at += 1 << kind;
	if (kind === 0) return b.readUInt8(at);
	if (kind === 1) return b.readUInt16BE(at) & 0x3fff;
	if (kind === 2) return b.readUInt32BE(at) & 0x3fff_ffff;
	return (b.readUInt32BE(at) & 0x3fff_ffff) * 2 ** 32 + b.readUInt32BE(at + 4);
}

function bytes(r: Reader, n: number): Buffer {
	if (r.at + n > r.b.length) throw new RangeError("frame longer than its packet");
	r.at += n;
	return r.b.subarray(r.at - n, r.at);
}

/** Newest range first, then gap and length of the older ones; `waited`: ms since the newest packet. */
export function putAck(b: Buffer, at: number, got: Ranges, waited: number): number {
	const n = Math.min(got.length, MAX_RANGES);
	const [from, to] = got[got.length - 1];
	at = b.writeUInt8(ACK, at);
	at = putNumber(b, at, to - 1);
	at = putNumber(b, at, Math.min(2 ** 20, Math.round(waited * 1000)));
	at = putNumber(b, at, n - 1);
	at = putNumber(b, at, to - from - 1);
	for (let i = 1; i < n; i++) {
		const [newer, older] = [got[got.length - i], got[got.length - i - 1]];
		at = putNumber(b, at, newer[0] - older[1] - 1);
		at = putNumber(b, at, older[1] - older[0] - 1);
	}
	return at;
}

function readAck(r: Reader): { ranges: Ranges; waited: number } {
	let to = number(r) + 1;
	const waited = number(r) / 1000;
	const more = number(r);
	if (more >= MAX_RANGES) throw new RangeError("too many ranges");
	let from = to - 1 - number(r);
	const ranges: Ranges = [[from, to]];
	for (let i = 0; i < more; i++) {
		to = from - 1 - number(r);
		from = to - 1 - number(r);
		ranges.push([from, to]);
	}
	if (from < 0) throw new RangeError("range below 0");
	return { ranges: ranges.reverse(), waited };
}

/** Bytes in front of the data of a piece. */
export const pieceHead = (id: number, offset: number) => 3 + numberSize(id) + numberSize(offset);

export function putPiece(b: Buffer, at: number, p: Piece): number {
	at = b.writeUInt8(p.end ? STREAM_END : STREAM, at);
	at = putNumber(b, at, p.id);
	at = putNumber(b, at, p.offset);
	at = b.writeUInt16BE(p.data.length, at);
	b.set(p.data, at);
	return at + p.data.length;
}

export const putPing = (b: Buffer, at: number) => b.writeUInt8(PING, at);
export const putMaxData = (b: Buffer, at: number, max: number) => putNumber(b, b.writeUInt8(MAX_DATA, at), max);
export const putMaxStreams = (b: Buffer, at: number, max: number) => putNumber(b, b.writeUInt8(MAX_STREAMS, at), max);
export const putMaxStream = (b: Buffer, at: number, id: number, max: number) => putNumber(b, putNumber(b, b.writeUInt8(MAX_STREAM, at), id), max);
export const putClose = (b: Buffer, at: number) => b.writeUInt8(CLOSE, at);
/** A question to a new address, and its answer: both are the same 8 bytes. */
export const [QUESTION_SIZE, putQuestion, putAnswer] = [8, putToken(QUESTION), putToken(ANSWER)];
function putToken(kind: number) {
	return (b: Buffer, at: number, token: Uint8Array): number => {
		b.set(token, b.writeUInt8(kind, at));
		return at + 1 + token.length;
	};
}
export function putDatagram(b: Buffer, at: number, data: Uint8Array): number {
	at = b.writeUInt16BE(data.length, b.writeUInt8(DATAGRAM, at));
	b.set(data, at);
	return at + data.length;
}

export type Frames = {
	ack: (ranges: Ranges, waited: number) => void;
	piece: (p: Piece) => void;
	maxData: (max: number) => void;
	maxStream: (id: number, max: number) => void;
	maxStreams: (max: number) => void;
	datagram: (data: Buffer) => void;
	close: () => void;
	question: (token: Buffer) => void;
	answer: (token: Buffer) => void;
};

/**
 * Reads the frames of a packet; gives whether the packet needs an acknowledgment. Throws when
 * something is wrong: only the other side itself can have sent that, so it ends the connection.
 */
export function readFrames(b: Buffer, on: Frames): boolean {
	const r = { b, at: 0 };
	let asks = false;
	while (r.at < b.length) {
		const kind = b[r.at++];
		if (kind === PAD) continue;
		if (kind !== ACK && kind !== CLOSE && kind !== QUESTION && kind !== ANSWER) asks = true;
		if (kind === STREAM || kind === STREAM_END) {
			const [id, offset] = [number(r), number(r)];
			on.piece({ id, offset, data: bytes(r, bytes(r, 2).readUInt16BE()), end: kind === STREAM_END });
		} else if (kind === ACK) {
			const { ranges, waited } = readAck(r);
			on.ack(ranges, waited);
		} else if (kind === MAX_DATA) on.maxData(number(r));
		else if (kind === MAX_STREAM) on.maxStream(number(r), number(r));
		else if (kind === MAX_STREAMS) on.maxStreams(number(r));
		else if (kind === DATAGRAM) on.datagram(bytes(r, bytes(r, 2).readUInt16BE()));
		else if (kind === CLOSE) on.close();
		else if (kind === QUESTION) on.question(bytes(r, QUESTION_SIZE));
		else if (kind === ANSWER) on.answer(bytes(r, QUESTION_SIZE));
		else if (kind !== PING) throw new RangeError(`unknown frame ${kind}`);
	}
	return asks;
}
