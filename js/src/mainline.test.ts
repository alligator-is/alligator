// Pure parts of the Mainline DHT against vectors/mainline.json (SPEC 2.5): bencoding, messages, entry, cache.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Bencode, BENCODE_DEPTH, decodeBencode, encodeBencode } from "./bencode.ts";
import { fromHex, toHex } from "./bytes.ts";
import { blindPublicKey, createBlindedKey, mainlineBlindFactor, signBlinded } from "./dht-blind.ts";
import { encodeDhtCache } from "./dht-cache.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, parsePeerId, peerIdEd25519, type Profile, verifyEd25519 } from "./identity.ts";
import { decodeMainlineCache } from "./mainline-cache.ts";
import { createMainlineEntry, fillMainlinePacket, mainlineKey, MAINLINE_SIZES, mainlineTarget, openMainlineEntry } from "./mainline-entry.ts";
import { decodeMainlineAnswer, encodeMainlineQuery, type MainlineEntry, type MainlineQuery } from "./mainline-message.ts";
import { decodeDns, DNS_TYPE, encodeDns, ipBytes, netKey } from "./mdns.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { pkarrSignable, z32Encode } from "./pkarr.ts";

type Item = { k: string; seq: number; sig: string; v: string };
type Json = { s: string } | { i: number } | { l: Json[] } | { d: [string, Json][] };
type Answer = { t: string; refused?: true; id: string; nodes: [string, string, number][]; token: string | null; item: Item | null };
type Vectors = {
	keys: { seed: string; peerId: string; appKey: string; kNet: string; day: number; factor: string; scalar: string; mKey: string; target: string }[];
	bep44: { k: string; scalar: string; prefix: string; seq: number; v: string; signable: string; target: string; sig: string };
	bencode: { valid: { hex: string; value: Json }[]; invalid: { what: string; hex: string }[] };
	requests: { kind: MainlineQuery["kind"]; t: string; id: string; target?: string; token?: string; item?: Item; hex: string }[];
	answers: { what: string; hex: string; result: Answer | null }[];
	created: { what: string; seed: string; profile: Profile; peerId: string; appKey: string; day: number; addrs: string[]; seq: number; nonce: string; k: string; sig: string; v: string }[];
	read: { what: string; peerId: string; appKey: string; day: number; nowMs: number; item: Item; result: { addrs?: string[]; error?: string } }[];
	paddings: [number, number | null][];
	cache: { contacts: [string, string, number, number][]; hex: string; invalid: { what: string; hex: string }[] };
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/mainline.json", import.meta.url), "utf8")) as Vectors;
const entryOf = (x: Item): MainlineEntry => ({ k: fromHex(x.k), seq: x.seq, sig: fromHex(x.sig), v: fromHex(x.v) });

/** The value of the vectors: the keys of a dictionary as text with one character per byte. */
function valueOf(j: Json): Bencode {
	if ("s" in j) return fromHex(j.s);
	if ("i" in j) return j.i;
	if ("l" in j) return j.l.map(valueOf);
	return new Map(j.d.map(([k, x]) => [String.fromCharCode(...fromHex(k)), valueOf(x)]));
}

test("bencoding: vectors", () => {
	for (const x of v.bencode.valid) {
		assert.deepEqual(decodeBencode(fromHex(x.hex)), valueOf(x.value), x.hex);
		assert.deepEqual(decodeBencode(encodeBencode(valueOf(x.value))), valueOf(x.value), x.hex);
	}
	for (const x of v.bencode.invalid) assert.throws(() => decodeBencode(fromHex(x.hex)), (e) => isAlligatorError(e) && e.code === "bencode", x.what);
});

test("bencoding: strangers cannot make reading fail in another way", () => {
	const text = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
	assert.throws(() => decodeBencode(text("l".repeat(1500))), (e) => isAlligatorError(e) && e.code === "bencode");
	assert.throws(() => decodeBencode(text("d1:a".repeat(300))), (e) => isAlligatorError(e) && e.code === "bencode");
	decodeBencode(text("l".repeat(BENCODE_DEPTH) + "e".repeat(BENCODE_DEPTH)));
	const starts = v.answers.map((x) => fromHex(x.hex));
	for (let i = 0; i < 20_000; i++) {
		const b = starts[i % starts.length]!.slice();
		const noise = randomBytes(4);
		b[noise[0]! % b.length] = noise[1]!;
		b[(noise[2]! * 7) % b.length] = text("dlie0123456789:")[noise[3]! % 15]!;
		decodeMainlineAnswer(b); // never throws
		decodeMainlineAnswer(new Uint8Array(randomBytes(i % 60)));
	}
});

test("messages of Mainline: vectors", () => {
	for (const x of v.requests) {
		const q: MainlineQuery =
			x.kind === "put" ? { kind: x.kind, token: fromHex(x.token!), entry: entryOf(x.item!) } : x.kind === "ping" ? { kind: x.kind } : { kind: x.kind, target: fromHex(x.target!) };
		assert.equal(toHex(encodeMainlineQuery(fromHex(x.t), fromHex(x.id), q)), x.hex, x.kind);
		assert.equal(decodeMainlineAnswer(fromHex(x.hex)), undefined, "the node answers no question");
	}
	for (const x of v.answers) {
		const r = decodeMainlineAnswer(fromHex(x.hex));
		if (!x.result || !r) {
			assert.equal(r ?? null, x.result, x.what);
			continue;
		}
		const { result: want } = x;
		if ("refused" in r || want.refused) {
			assert.deepEqual({ t: toHex(r.txid), refused: "refused" in r }, want, x.what);
			continue;
		}
		const e = r.entry;
		const got = {
			t: toHex(r.txid),
			id: toHex(r.id),
			nodes: r.nodes.map((n) => [toHex(n.id), n.ip.join("."), n.port]),
			token: r.token ? toHex(r.token) : null,
			item: e ? { k: toHex(e.k), seq: e.seq, sig: toHex(e.sig), v: toHex(e.v) } : null,
		};
		assert.deepEqual(got, want, x.what);
	}
});

test("entry in Mainline: the example of BEP 44", () => {
	const x = v.bep44;
	const signable = pkarrSignable(x.seq, fromHex(x.v));
	assert.equal(toHex(signable), x.signable);
	assert.equal(toHex(mainlineTarget(fromHex(x.k))), x.target);
	assert.ok(verifyEd25519(fromHex(x.sig), signable, fromHex(x.k)));
	assert.equal(toHex(signBlinded({ publicKey: fromHex(x.k), scalar: fromHex(x.scalar), prefix: fromHex(x.prefix) }, signable)), x.sig);
});

test("entry in Mainline: vectors", () => {
	for (const x of v.keys) {
		const peer = parsePeerId(fromHex(x.peerId));
		const kNet = netKey(x.appKey);
		assert.equal(toHex(kNet), x.kNet);
		const h = mainlineBlindFactor(kNet, peer, x.day);
		assert.equal(toHex(h), x.factor);
		assert.equal(toHex(blindPublicKey(peerIdEd25519(peer), h)), x.mKey);
		assert.equal(toHex(createBlindedKey(fromHex(x.seed), h).scalar), x.scalar);
		assert.equal(toHex(mainlineKey(kNet, peer, x.day)), x.mKey);
		assert.equal(toHex(mainlineTarget(fromHex(x.mKey))), x.target);
	}
	for (const x of v.created) {
		const id = createIdentity(fromHex(x.seed), x.profile);
		assert.equal(toHex(id.peerId), x.peerId, x.what);
		const e = createMainlineEntry(id, netKey(x.appKey), x.addrs.map(parseMultiaddr), x.seq, x.day, fromHex(x.nonce));
		assert.deepEqual({ k: toHex(e.k), sig: toHex(e.sig), v: toHex(e.v) }, { k: x.k, sig: x.sig, v: x.v }, x.what);
		assert.ok(MAINLINE_SIZES.includes(e.v.length), x.what);
	}
	for (const x of v.read) {
		const peer = parsePeerId(fromHex(x.peerId));
		const kNet = netKey(x.appKey);
		const r = openMainlineEntry(entryOf(x.item), mainlineKey(kNet, peer, x.day), peer, kNet, x.nowMs);
		assert.deepEqual("addrs" in r ? { addrs: r.addrs.map(multiaddrText) } : r, x.result, x.what);
	}
});

test("the packet of an entry has one of two sizes", () => {
	const [small, large] = MAINLINE_SIZES as [number, number];
	const header = (n: number) => {
		const p = new Uint8Array(n);
		p[2] = 0x84;
		return p;
	};
	for (const [length, size] of [[12, small], [small - 12, small], [small - 11, large], [large - 12, large]] as const) assert.equal(fillMainlinePacket(header(length)).length, size, String(length));
	const tooLarge = (e: unknown) => isAlligatorError(e) && e.code === "mainline";
	assert.throws(() => fillMainlinePacket(header(large - 11)), tooLarge);
	const name = `_alligator.${z32Encode(new Uint8Array(32))}`;
	for (const [n, size] of v.paddings) {
		const strings = Array.from({ length: Math.max(1, Math.ceil(n / 255)) }, (_, i) => Math.min(255, n - i * 255));
		const data = new Uint8Array(strings.flatMap((l) => [l, ...new Uint8Array(l).fill(0x61)]));
		const packet = encodeDns({ id: 0, flags: 0x8400, questions: [], answers: [{ name, type: DNS_TYPE.txt, cls: 1, ttl: 300, data }], authorities: [], additionals: [] });
		if (size === null) assert.throws(() => fillMainlinePacket(packet), tooLarge, String(n));
		else assert.equal(fillMainlinePacket(packet).length, size, String(n));
	}
	// every filled packet stays DNS
	for (const x of v.created) assert.equal(decodeDns(fromHex(x.v))?.additionals.length, 1, x.what);
});

test("mainline.cache: vectors", () => {
	const list = v.cache.contacts.map(([id, ip, port, seen]) => ({ peerId: fromHex(id), ip: ipBytes(ip)!, port, seen }));
	assert.equal(toHex(encodeDhtCache(list)), v.cache.hex);
	assert.deepEqual(decodeMainlineCache(fromHex(v.cache.hex)), list);
	for (const x of v.cache.invalid) assert.throws(() => decodeMainlineCache(fromHex(x.hex)), x.what);
});
