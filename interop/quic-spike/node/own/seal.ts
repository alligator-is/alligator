/**
 * A packet of data: kind (1) ‖ number of the connection (8) ‖ counter (4, masked) ‖ content with
 * ChaCha20-Poly1305. The nonce is the whole counter, which never comes twice in a direction,
 * so one key for each direction is enough. The mask hides the counter as in RFC 9001 5.4.
 */
import { chacha20, chacha20poly1305 } from "../../../../js/node_modules/@noble/ciphers/chacha.js";
import { blake2s } from "../../../../js/node_modules/@noble/hashes/blake2.js";
import { CID, DATA } from "./wire.ts";

const HEAD = 1 + CID + 4;
/** Bytes of a packet around its content. */
export const OVERHEAD = HEAD + 16;

/** Free bytes in front, so that the content begins at a multiple of 4: the cipher wants that. */
const SHIFT = 3;

export type Keys = { content: Uint8Array; mask: Uint8Array };

const derive = (k: Uint8Array, what: string) => blake2s(Buffer.from(`alligator/2 udp ${what}`), { key: k });
/** The keys of a direction from the one that Noise gives. */
export const packetKeys = (k: Uint8Array): Keys => ({ content: derive(k, "content"), mask: derive(k, "counter") });

function nonce(counter: number): Uint8Array {
	const n = Buffer.alloc(12);
	n.writeUInt32LE(counter >>> 0, 4);
	n.writeUInt32LE(Math.floor(counter / 2 ** 32), 8);
	return n;
}

/** The first 16 bytes of the sealed content choose the mask: 4 for the block, 12 as nonce. */
function mask(k: Keys, packet: Buffer): void {
	const m = chacha20(k.mask, Uint8Array.from(packet.subarray(HEAD + 4, HEAD + 16)), new Uint8Array(4), undefined, packet.readUInt32LE(HEAD));
	for (let i = 0; i < 4; i++) packet[1 + CID + i] ^= m[i];
}

export function sealPacket(k: Keys, cid: Uint8Array, counter: number, content: Uint8Array): Buffer {
	const p = Buffer.allocUnsafeSlow(SHIFT + OVERHEAD + content.length).subarray(SHIFT);
	p[0] = DATA;
	p.set(cid, 1);
	p.writeUInt32BE(counter >>> 0, 1 + CID);
	chacha20poly1305(k.content, nonce(counter), p.subarray(0, HEAD)).encrypt(content, p.subarray(HEAD));
	mask(k, p);
	return p;
}

/** The counter whose lower 32 bits came, nearest to the next one expected (RFC 9000 A.3). */
export function wholeCounter(expected: number, low: number): number {
	const n = Math.floor(expected / 2 ** 32) * 2 ** 32 + low;
	if (n + 2 ** 31 <= expected) return n + 2 ** 32;
	return n > expected + 2 ** 31 && n >= 2 ** 32 ? n - 2 ** 32 : n;
}

/** Counter and content, or undefined when somebody else made the packet. Changes `packet`. */
export function openPacket(k: Keys, packet: Buffer, expected: number): { counter: number; content: Buffer } | undefined {
	if (packet.length < OVERHEAD) return undefined;
	mask(k, packet);
	const counter = wholeCounter(expected, packet.readUInt32BE(1 + CID));
	try {
		const c = chacha20poly1305(k.content, nonce(counter), packet.subarray(0, HEAD)).decrypt(Uint8Array.from(packet.subarray(HEAD))); // a copy: much faster when aligned
		return { counter, content: Buffer.from(c.buffer, c.byteOffset, c.length) };
	} catch {
		return undefined;
	}
}
