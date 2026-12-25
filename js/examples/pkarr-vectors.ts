/**
 * Generates vectors/pkarr.json (SPEC 2, PLANUNG 4.7):
 *
 *   node examples/pkarr-vectors.ts ../spec/vectors/pkarr.json
 *
 * - `z32`: z-base32 of 32 bytes; `z32Invalid`: texts that are rejected when read.
 * - `identity`: name at the relays per peer, `appKey` and day, and the key `k` of the TXT record.
 * - `signable`: BEP44 form `3:seqi…e1:v…:` before the packet.
 * - `create`: name and payload for the relay with fixed time and nonce (byte-identical in all languages).
 * - `open`: check and open a payload fetched under the name of a day: addresses or the error
 *   (`size`, `signature`, `future`, `dns`, `txt`, `decrypt`, `ticket`).
 * - `days`: under the names of which days a peer is searched for at a time (ms).
 */
import { writeFileSync } from "node:fs";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { base32Encode, concatBytes, fromHex, toHex } from "../src/bytes.ts";
import { encodeValue } from "../src/cbor.ts";
import { createIdentity, peerIdEd25519, type Profile } from "../src/identity.ts";
import { DNS_TYPE, encodeDns, netKey } from "../src/mdns.ts";
import { multiaddrText, parseMultiaddr } from "../src/multiaddr.ts";
import { createBlindedKey, pkarrBlindFactor, signBlinded } from "../src/dht-blind.ts";
import { pkarrKey, pkarrSignable, z32Decode, z32Encode } from "../src/pkarr.ts";
import { createPkarr, openPkarr, pkarrDays, pkarrName } from "../src/pkarr-relay.ts";

const S1 = "01".repeat(32);
const S2 = "02".repeat(32);
const APP = "interop";
const TS = 1_797_840_000_000_000; // 2026-12-21, µs
const NOW = TS + 60_000_000;
const DAY = Math.floor(TS / 86_400_000_000);
const NONCE = "0102030405060708090a0b0c";
const idOf = (seed: string, profile: Profile) => createIdentity(fromHex(seed), profile);

const z32 = [new Uint8Array(32), new Uint8Array(32).fill(0xff), Uint8Array.from({ length: 32 }, (_, i) => i), peerIdEd25519(idOf(S1, "classic").peerId)].map((b) => ({ hex: toHex(b), z32: z32Encode(b) }));
const z32Invalid = [
	{ what: "character l not in the alphabet", text: "l" + z32[0]!.z32.slice(1) },
	{ what: "upper case", text: z32[3]!.z32.toUpperCase() },
	{ what: "padding bits not zero", text: z32[0]!.z32.slice(0, 51) + "b" },
	{ what: "53 characters", text: z32[0]!.z32 + "y" },
];

for (const c of z32) if (toHex(z32Decode(c.z32)!) !== c.hex) throw new Error(`z32 ${c.hex}`);
for (const c of z32Invalid) if (z32Decode(c.text) !== undefined) throw new Error(`z32 valid: ${c.what}`);

const identity = (
	[
		[S1, "classic", APP, DAY],
		[S1, "pq", APP, DAY],
		[S2, "classic", APP, DAY],
		[S2, "classic", APP, DAY + 1],
		[S2, "classic", "other", DAY],
	] as const
).map(([seed, profile, appKey, day]) => {
	const p = idOf(seed, profile).peerId;
	return { seed, profile, appKey, day, name: pkarrName(netKey(appKey), p, day), key: toHex(pkarrKey(netKey(appKey), p)) };
});

const signable = [
	{ timestampUs: 0, packet: "" },
	{ timestampUs: TS, packet: "000084000000000000000000" },
].map((c) => ({ ...c, hex: toHex(pkarrSignable(c.timestampUs, fromHex(c.packet))) }));

const ADDRS = ["/ip4/203.0.113.7/tcp/4100", "/ip6/2001:db8::7/tcp/4100"];
const MANY = Array.from({ length: 8 }, (_, i) => `/ip6/2001:db8::${i + 1}/tcp/${4100 + i}`);
const createCases = (
	[
		["classic, two addresses", S2, "classic", APP, ADDRS],
		["pq, one address", S1, "pq", APP, ADDRS.slice(0, 1)],
		["without addresses", S2, "classic", APP, []],
		["eight addresses, TXT in two parts", S2, "classic", APP, MANY],
	] as const
).map(([what, seed, profile, appKey, addrs]) => ({
	what,
	seed,
	profile,
	appKey,
	addrs: [...addrs],
	timestampUs: TS,
	nonce: NONCE,
	...published(createPkarr(idOf(seed, profile), netKey(appKey), addrs.map(parseMultiaddr), TS, fromHex(NONCE))),
}));
function published(e: { name: string; payload: Uint8Array }) {
	return { name: e.name, payload: toHex(e.payload) };
}

// Building blocks for broken payloads
const enc = new TextEncoder();
const id2 = idOf(S2, "classic");
const key2 = createBlindedKey(fromHex(S2), pkarrBlindFactor(netKey(APP), id2.peerId, DAY));
const signed = (ts: number, packet: Uint8Array) => concatBytes(signBlinded(key2, pkarrSignable(ts, packet)), u64(ts), packet);
function u64(n: number): Uint8Array {
	const b = new Uint8Array(8);
	new DataView(b.buffer).setBigUint64(0, BigInt(n));
	return b;
}
const txt = (name: string, data: Uint8Array, cls = 1) => encodeDns({ id: 0, flags: 0x8400, questions: [], answers: [{ name, type: DNS_TYPE.txt, cls, ttl: 3600, data }], authorities: [], additionals: [] });
const str = (s: string) => concatBytes(Uint8Array.of(s.length), enc.encode(s));
const sealedText = (plain: Uint8Array) => base32Encode(concatBytes(fromHex(NONCE), chacha20poly1305(pkarrKey(netKey(APP), id2.peerId), fromHex(NONCE)).encrypt(plain)));
const name2 = `_alligator.${pkarrName(netKey(APP), id2.peerId, DAY)}`;
const good = fromHex(createCases[0]!.payload);
const flip = (b: Uint8Array, i: number) => {
	const c = b.slice();
	c[i]! ^= 1;
	return c;
};

type OpenCase = { what: string; payload: Uint8Array; seed: string; profile: Profile; appKey: string; nowUs: number; day?: number };
const openCases: OpenCase[] = [
	...createCases.map((c) => ({ what: c.what, payload: fromHex(c.payload), seed: c.seed, profile: c.profile, appKey: c.appKey, nowUs: NOW })),
	{ what: "wrong appKey", payload: good, seed: S2, profile: "classic", appKey: "other", nowUs: NOW },
	{ what: "name of another day", payload: good, seed: S2, profile: "classic", appKey: APP, nowUs: NOW, day: DAY + 1 },
	{ what: "other peer", payload: good, seed: S1, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "signature modified", payload: flip(good, 5), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "timestamp modified", payload: flip(good, 71), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "packet modified", payload: flip(good, good.length - 1), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "exactly 5 min ahead", payload: good, seed: S2, profile: "classic", appKey: APP, nowUs: TS - 300_000_000 },
	{ what: "more than 5 min ahead", payload: good, seed: S2, profile: "classic", appKey: APP, nowUs: TS - 300_000_001 },
	{ what: "too short", payload: good.subarray(0, 83), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "too long", payload: signed(TS, new Uint8Array(1001)), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "not DNS", payload: signed(TS, new Uint8Array(20)), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT under another name", payload: signed(TS, txt(`_other.${pkarrName(netKey(APP), id2.peerId, DAY)}`, str(sealedText(encodeValue([id2.peerId, []]))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT with class 0x8001", payload: signed(TS, txt(name2, str(sealedText(encodeValue([id2.peerId, []]))), 0x8001)), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "name in upper case", payload: signed(TS, txt(name2.toUpperCase(), str(sealedText(encodeValue([id2.peerId, []]))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT length too large", payload: signed(TS, txt(name2, concatBytes(Uint8Array.of(9), enc.encode("abc")))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT not base32", payload: signed(TS, txt(name2, str("!!!!"))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT too short for nonce and tag", payload: signed(TS, txt(name2, str(base32Encode(new Uint8Array(27))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "ticket of another peer", payload: signed(TS, txt(name2, str(sealedText(encodeValue([idOf(S1, "classic").peerId, []]))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "not a ticket", payload: signed(TS, txt(name2, str(sealedText(enc.encode("xyz"))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
];
const open = openCases.map((c) => {
	const day = c.day ?? DAY;
	const r = openPkarr(c.payload, idOf(c.seed, c.profile).peerId, netKey(c.appKey), c.nowUs, day);
	return { what: c.what, seed: c.seed, profile: c.profile, appKey: c.appKey, nowUs: c.nowUs, day, payload: toHex(c.payload), ...("error" in r ? { error: r.error } : { addrs: r.addrs.map(multiaddrText) }) };
});

const midnight = DAY * 86_400_000;
const days = [midnight - 1, midnight, midnight + 3_599_999, midnight + 3_600_000].map((nowMs) => ({ nowMs, days: pkarrDays(nowMs) }));

const out = { z32, z32Invalid, identity, signable, create: createCases, open, days };
writeFileSync(process.argv[2] ?? "../spec/vectors/pkarr.json", JSON.stringify(out, null, "\t") + "\n");
for (const c of open) console.log(c.what.padEnd(32), "error" in c ? c.error : `ok ${c.addrs!.length}`);
