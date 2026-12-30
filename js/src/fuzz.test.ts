/**
 * Fuzzing of the decoders and the state machine (phase 2, step 2.7), without an extra package:
 * a small mutator over the test vectors as the seed corpus. The randomness is seeded,
 * every finding can be reproduced with the same seed.
 *
 *   FUZZ_ITERS=200000 FUZZ_SEED=7 node --test src/fuzz.test.ts
 *
 * Checked: only AlligatorError as an error (no TypeError, RangeError …), and what a
 * decoder accepts, the encoder encodes back to exactly the same bytes (SPEC 5.4).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { decodeBencode, encodeBencode } from "./bencode.ts";
import { concatBytes, fromHex, toHex } from "./bytes.ts";
import { newCallState, STREAM_WINDOW, stepCall, type CallEvent } from "./callstate.ts";
import { decodeValue, encodeValue } from "./cbor.ts";
import { decodeDhtEntry, dhtPad, encodeDhtEntry } from "./dht-entry.ts";
import { decodeDhtMessage, type DhtMessage, encodeDhtAnswer, encodeDhtRequest, openDhtPacket, sealDhtPacket } from "./dht-message.ts";
import { isAlligatorError } from "./errors.ts";
import { decodeFrames, encodeFrames } from "./frames.ts";
import { decodeHello, encodeHello } from "./hello.ts";
import { parsePeerId, parsePeerIdText, peerIdText } from "./identity.ts";
import { decodeMainlineAnswer, MAINLINE_MAX_NODES, MAINLINE_MAX_TOKEN, MAINLINE_MAX_VALUE } from "./mainline-message.ts";
import { decodeManifest, encodeManifest } from "./manifest.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { parseRenewalPayload } from "./renewals.ts";

const ITERS = Number(process.env.FUZZ_ITERS ?? 20_000);
const SEED = Number(process.env.FUZZ_SEED ?? 1);

/** xorshift32, seeded */
function rng(seed: number): () => number {
	let x = seed >>> 0 || 1;
	return () => {
		x ^= x << 13;
		x >>>= 0;
		x ^= x >>> 17;
		x ^= x << 5;
		x >>>= 0;
		return x;
	};
}

function vectorHex(file: string, field: string, ...lists: string[]): Uint8Array[] {
	const doc = JSON.parse(readFileSync(new URL(`../../spec/vectors/${file}`, import.meta.url), "utf8"));
	return lists.flatMap((l) => (doc[l] as Array<Record<string, unknown>>).map((it) => it[field]).filter((h): h is string => typeof h === "string").map(fromHex));
}

/** Bytes that often have a meaning in CBOR heads and frames */
const INTERESTING = [0x00, 0x01, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1f, 0x40, 0x5f, 0x60, 0x7f, 0x80, 0x9f, 0xa0, 0xbf, 0xc0, 0xf4, 0xf5, 0xf6, 0xf7, 0xf9, 0xfa, 0xfb, 0xff];

/** Applies 1–4 random changes to a copy. */
function mutate(r: () => number, seeds: Uint8Array[], b: Uint8Array): Uint8Array {
	let a = Array.from(b);
	for (let k = 1 + (r() % 4); k > 0; k--) {
		const pos = a.length ? r() % a.length : 0;
		switch (r() % 8) {
			case 0: // flip a bit
				if (a.length) a[pos]! ^= 1 << (r() % 8);
				break;
			case 1: // interesting byte
				if (a.length) a[pos] = INTERESTING[r() % INTERESTING.length]!;
				break;
			case 2: // insert a byte
				a.splice(pos, 0, r() & 0xff);
				break;
			case 3: // delete bytes
				a.splice(pos, 1 + (r() % 4));
				break;
			case 4: // truncate
				a = a.slice(0, pos);
				break;
			case 5: { // insert a piece of another seed
				const o = seeds[r() % seeds.length]!;
				const from = o.length ? r() % o.length : 0;
				a.splice(pos, 0, ...o.subarray(from, from + 1 + (r() % 16)));
				break;
			}
			case 6: // duplicate a piece
				a.splice(pos, 0, ...a.slice(pos, pos + 1 + (r() % 8)));
				break;
			default: // random byte
				if (a.length) a[pos] = r() & 0xff;
		}
	}
	return Uint8Array.from(a);
}

/**
 * Runs `check` over seeds and mutations. `check` returns the re-encoded bytes
 * (or undefined if rejected) and throws only AlligatorError.
 */
function fuzz(name: string, seeds: Uint8Array[], check: (b: Uint8Array, r: number) => Uint8Array | undefined): void {
	test(`Fuzz ${name} (${ITERS} inputs, seed ${SEED})`, () => {
		const r = rng(SEED);
		let accepted = 0;
		for (let i = 0; i < ITERS + seeds.length; i++) {
			const b = i < seeds.length ? seeds[i]! : mutate(r, seeds, seeds[r() % seeds.length]!);
			const extra = r();
			let re: Uint8Array | undefined;
			try {
				re = check(b, extra);
			} catch (e) {
				if (isAlligatorError(e)) continue;
				assert.fail(`${name}: ${String(e)} at ${toHex(b)} (extra ${extra})`);
			}
			if (re === undefined) continue;
			accepted++;
			assert.equal(toHex(re), toHex(b), `${name}: accepted, but encoded differently`);
		}
		assert.ok(accepted > 0, "nothing accepted: check the seed corpus");
	});
}

const frameSeeds = vectorHex("frames.json", "hex", "values", "invalid_values", "frames", "invalid_frames");

fuzz("CBOR value", frameSeeds, (b) => encodeValue(decodeValue(b)));
fuzz("Frames", frameSeeds, (b) => encodeFrames(decodeFrames(b)));
// HELLO: the receiver ignores content and length of `pad` (SPEC 4), so accepted
// bytes are not unique. Checked is that the result encodes stably.
fuzz("HELLO", vectorHex("hello.json", "hex", "valid", "invalid"), (b, x) => {
	const initiator = (x & 1) !== 0;
	const profile = x & 2 ? "pq" : "classic";
	const once = encodeHello(decodeHello(b, initiator, profile), initiator);
	const twice = encodeHello(decodeHello(once, initiator, profile), initiator);
	assert.equal(toHex(twice), toHex(once), "HELLO: not encoded stably");
	return b; // accepted
});
fuzz("Manifest", vectorHex("manifest.json", "hex", "valid", "invalid", "wrong_hash"), (b) => encodeManifest(decodeManifest(b)));
fuzz("peer ID", vectorHex("identity.json", "peer_id", "text_valid", "invalid_peer_ids"), (b) => parsePeerIdText(peerIdText(parsePeerId(b))));

fuzz("multiaddr", vectorHex("multiaddr.json", "hex", "valid", "invalid_bytes"), (b) => parseMultiaddr(multiaddrText(b)));

function encodeDhtMessage(m: DhtMessage): Uint8Array {
	return "request" in m ? encodeDhtRequest(m.request) : encodeDhtAnswer(m.answer);
}

const dhtSeeds = vectorHex("dht.json", "hex", "messages", "bad_signatures", "bad_messages");
fuzz("DHT message", dhtSeeds, (b) => encodeDhtMessage(decodeDhtMessage(b)));
// Mainline: sent by anybody. The keys of a dictionary may come in any order, so accepted bytes are
// not unique; checked is that the result encodes stably.
fuzz("Mainline answer", vectorHex("mainline.json", "hex", "requests", "answers"), (b) => {
	const a = decodeMainlineAnswer(b);
	const once = encodeBencode(decodeBencode(b));
	assert.equal(once.length, b.length, "bencode: another length");
	assert.equal(toHex(encodeBencode(decodeBencode(once))), toHex(once), "bencode: not encoded stably");
	if (a && !("refused" in a)) assert.ok(a.nodes.length <= MAINLINE_MAX_NODES && (a.token?.length ?? 0) <= MAINLINE_MAX_TOKEN && (a.entry?.v.length ?? 0) <= MAINLINE_MAX_VALUE, "more than allowed");
	return b; // accepted
});
fuzz("DHT entry", vectorHex("dht.json", "hex", "entries", "opened", "bad_entries"), (b) => encodeDhtEntry(decodeDhtEntry(b)));
// What a packet carries: length, message and zero bytes up to one of the three sizes. Without the
// key nobody gets this far, but the other nodes of the network do.
fuzz("DHT packet", dhtSeeds.map((b) => dhtPad(b, 2 + b.length)), (b, x) => {
	const key = new Uint8Array(32).fill(3);
	const nonce = new Uint8Array(12);
	const plain = new Uint8Array([256, 416, 1232][x % 3]! - 28);
	if (b.length > plain.length) return undefined;
	plain.set(b);
	const p = concatBytes(nonce, chacha20poly1305(key, nonce, new TextEncoder().encode("alligator/2 dht")).encrypt(plain));
	assert.equal(toHex(sealDhtPacket(key, openDhtPacket(key, p), nonce)), toHex(p), "DHT packet: sealed differently");
	return b; // accepted
});

/** The payload of a COSE_Sign1; undefined for a note that is broken on purpose. */
function payloadIn(note: Uint8Array): Uint8Array | undefined {
	try {
		const v = decodeValue(note);
		return Array.isArray(v) && v[2] instanceof Uint8Array ? v[2] : undefined;
	} catch {
		return undefined;
	}
}
// What the signer of a renewal decides itself: somebody with the right to renew can send anything here.
fuzz("renewal", vectorHex("renewal.json", "note", "renewals").flatMap((b) => payloadIn(b) ?? []), (b) => {
	const r = parseRenewalPayload(b);
	return r && encodeValue([r.signer, r.at, r.keys.map((k) => [k.id, k.seq, k.from]), r.marks.map((m) => [m.who, m.at, m.out ? (m.own ? 2 : 1) : 0])]);
});

const EVENTS = ["send_item", "send_done", "recv_item", "recv_credit", "recv_done", "recv_error", "cancel", "consumed", "conn_lost", "finish", "fail", "widen"] as const;

test(`Fuzz state machine (${ITERS} sequences, seed ${SEED})`, () => {
	const r = rng(SEED);
	for (let i = 0; i < ITERS; i++) {
		const callee = (r() & 1) === 1;
		let s = newCallState(callee, r() % 4, 42);
		let granted = s.in;
		let sendable = s.out;
		let delivered = 0;
		let consumed = 0;
		let sent = 0;
		let window = STREAM_WINDOW;
		const trace: string[] = [];
		for (let k = r() % 64; k > 0; k--) {
			const t = EVENTS[r() % EVENTS.length]!;
			const n = r() % 4 === 0 && t !== "widen" ? Number.MAX_SAFE_INTEGER : r() % 20;
			if (t === "consumed" && consumed >= delivered) continue;
			const ev = { type: t, value: k, n, code: n } as CallEvent;
			trace.push(`${t}:${n}`);
			const before = s;
			const [next, step] = stepCall(s, ev);
			s = next;
			const where = `${callee ? "callee" : "caller"} kind ${s.kind}: ${trace.join(" ")}`;
			if (before.phase === "closed") assert.ok(s.phase === "closed" && step.send.length === 0, `left CLOSED: ${where}`);
			if (t === "recv_credit" && s.out > before.out) sendable = Math.min(Number.MAX_SAFE_INTEGER, sendable + (s.out - before.out));
			for (const f of step.send) {
				assert.ok(f.type !== "notify" && f.type !== "pad" && f.id === 42, `wrong ID: ${where}`);
				if (f.type === "item") sent++;
				if (f.type === "credit") granted += f.n;
			}
			if (step.app?.type === "item") delivered++;
			if (t === "consumed") consumed++;
			if (t === "widen") window += n;
			assert.ok(delivered <= granted, `more ITEMs accepted than credits granted: ${where}`);
			assert.ok(sent <= sendable, `more ITEMs sent than credits were available: ${where}`);
			assert.ok(s.in <= window, `receive window too large: ${where}`);
		}
	}
});

/**
 * Cross-check with the Go fuzz corpus (vectors/fuzz-corpus.json, generated with
 * go/cmd/fuzzcorpus): every input is accepted or rejected the same way in TS, and the
 * re-encoded bytes match Go.
 */
test("fuzz corpus from Go: same decision and same bytes", () => {
	type Entry = { hex: string; initiator?: boolean; profile?: "classic" | "pq"; ok: boolean; re?: string; text?: string };
	const doc = JSON.parse(readFileSync(new URL("../../spec/vectors/fuzz-corpus.json", import.meta.url), "utf8")) as Record<string, Entry[]>;
	const run: Record<string, (b: Uint8Array, e: Entry) => Uint8Array> = {
		value: (b) => encodeValue(decodeValue(b)),
		frames: (b) => encodeFrames(decodeFrames(b)),
		manifest: (b) => encodeManifest(decodeManifest(b)),
		dht_message: (b) => encodeDhtMessage(decodeDhtMessage(b)),
		dht_entry: (b) => encodeDhtEntry(decodeDhtEntry(b)),
		hello: (b, e) => encodeHello(decodeHello(b, e.initiator!, e.profile!), e.initiator!),
		multiaddr: (b, e) => {
			const s = multiaddrText(b);
			assert.equal(s, e.text, `multiaddr ${e.hex}: other text than Go`);
			return parseMultiaddr(s);
		},
	};
	let n = 0;
	for (const [target, f] of Object.entries(run)) {
		for (const e of doc[target]!) {
			let re: string | undefined;
			try {
				re = toHex(f(fromHex(e.hex), e));
			} catch (err) {
				if (!isAlligatorError(err)) throw err;
			}
			assert.equal(re !== undefined, e.ok, `${target} ${e.hex}: Go ${e.ok ? "accepts" : "rejects"}`);
			if (e.ok) assert.equal(re, e.re, `${target} ${e.hex}: encoded differently than Go`);
			n++;
		}
	}
	assert.ok(n > 100, `only ${n} inputs`);
});

test("huge length fields are rejected immediately (memory bounded)", () => {
	for (const h of ["9b000000ffffffffff00", "5b000000ffffffffff00", "bb000000ffffffffff00", "7b000000ffffffffff00", "9a7fffffff00", "84019a7fffffff", "9f00ff", "5f00ff"]) {
		const t = process.cpuUsage(); // not the clock: other tests run at the same time
		assert.throws(() => decodeValue(fromHex(h)), isAlligatorError, h);
		assert.throws(() => decodeFrames(fromHex(h)), isAlligatorError, h);
		assert.ok(process.cpuUsage(t).user < 500_000, `${h} too slow`);
	}
});
