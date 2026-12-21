/**
 * Erzeugt vectors/pkarr.json (SPEC 2, PLANUNG 4.7):
 *
 *   node examples/pkarr-vectors.ts ../vectors/pkarr.json
 *
 * - `z32`: z-base32 von 32 Byte; `z32Invalid`: Texte, die beim Lesen abgelehnt werden.
 * - `identity`: Name unter pkarr und Schlüssel `k` des TXT-Eintrags je Peer und `appKey`.
 * - `signable`: BEP44-Form `3:seqi…e1:v…:` vor dem Paket.
 * - `create`: Nutzlast für den Relay mit fester Zeit und Nonce (byte-gleich in allen Sprachen).
 * - `open`: Nutzlast prüfen und öffnen: Adressen oder der Fehler (`size`, `signature`,
 *   `future`, `dns`, `txt`, `decrypt`, `ticket`).
 */
import { writeFileSync } from "node:fs";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { base32Encode, concatBytes, fromHex, toHex } from "../src/bytes.ts";
import { encodeValue } from "../src/cbor.ts";
import { createIdentity, peerIdEd25519, type Profile } from "../src/identity.ts";
import { DNS_TYPE, encodeDns, netKey } from "../src/mdns.ts";
import { multiaddrText, parseMultiaddr } from "../src/multiaddr.ts";
import { createPkarr, openPkarr, pkarrKey, pkarrName, pkarrSignable, z32Decode, z32Encode } from "../src/pkarr.ts";

const S1 = "01".repeat(32);
const S2 = "02".repeat(32);
const APP = "interop";
const TS = 1_797_840_000_000_000; // 2026-12-21, µs
const NOW = TS + 60_000_000;
const NONCE = "0102030405060708090a0b0c";
const idOf = (seed: string, profile: Profile) => createIdentity(fromHex(seed), profile);

const z32 = [new Uint8Array(32), new Uint8Array(32).fill(0xff), Uint8Array.from({ length: 32 }, (_, i) => i), peerIdEd25519(idOf(S1, "classic").peerId)].map((b) => ({ hex: toHex(b), z32: z32Encode(b) }));
const z32Invalid = [
	{ what: "Zeichen l nicht im Alphabet", text: "l" + z32[0]!.z32.slice(1) },
	{ what: "Großbuchstaben", text: z32[3]!.z32.toUpperCase() },
	{ what: "Füllbits nicht null", text: z32[0]!.z32.slice(0, 51) + "b" },
	{ what: "53 Zeichen", text: z32[0]!.z32 + "y" },
];

for (const c of z32) if (toHex(z32Decode(c.z32)!) !== c.hex) throw new Error(`z32 ${c.hex}`);
for (const c of z32Invalid) if (z32Decode(c.text) !== undefined) throw new Error(`z32 gültig: ${c.what}`);

const identity = (
	[
		[S1, "classic", APP],
		[S1, "pq", APP],
		[S2, "classic", APP],
		[S2, "classic", "anderes"],
	] as const
).map(([seed, profile, appKey]) => {
	const p = idOf(seed, profile).peerId;
	return { seed, profile, appKey, name: pkarrName(p), key: toHex(pkarrKey(netKey(appKey), p)) };
});

const signable = [
	{ timestampUs: 0, packet: "" },
	{ timestampUs: TS, packet: "000084000000000000000000" },
].map((c) => ({ ...c, hex: toHex(pkarrSignable(c.timestampUs, fromHex(c.packet))) }));

const ADDRS = ["/ip4/203.0.113.7/tcp/4100", "/ip6/2001:db8::7/tcp/4100"];
const MANY = Array.from({ length: 8 }, (_, i) => `/ip6/2001:db8::${i + 1}/tcp/${4100 + i}`);
const createCases = (
	[
		["classic, zwei Adressen", S2, "classic", APP, ADDRS],
		["pq, eine Adresse", S1, "pq", APP, ADDRS.slice(0, 1)],
		["ohne Adressen", S2, "classic", APP, []],
		["acht Adressen, TXT in zwei Teilen", S2, "classic", APP, MANY],
	] as const
).map(([what, seed, profile, appKey, addrs]) => ({
	what,
	seed,
	profile,
	appKey,
	addrs: [...addrs],
	timestampUs: TS,
	nonce: NONCE,
	payload: toHex(createPkarr(idOf(seed, profile), netKey(appKey), addrs.map(parseMultiaddr), TS, fromHex(NONCE))),
}));

// Bausteine für kaputte Nutzlasten
const enc = new TextEncoder();
const id2 = idOf(S2, "classic");
const signed = (seed: string, ts: number, packet: Uint8Array) => concatBytes(ed25519.sign(pkarrSignable(ts, packet), fromHex(seed)), u64(ts), packet);
function u64(n: number): Uint8Array {
	const b = new Uint8Array(8);
	new DataView(b.buffer).setBigUint64(0, BigInt(n));
	return b;
}
const txt = (name: string, data: Uint8Array, cls = 1) => encodeDns({ id: 0, flags: 0x8400, questions: [], answers: [{ name, type: DNS_TYPE.txt, cls, ttl: 3600, data }], authorities: [], additionals: [] });
const str = (s: string) => concatBytes(Uint8Array.of(s.length), enc.encode(s));
const sealedText = (plain: Uint8Array) => base32Encode(concatBytes(fromHex(NONCE), chacha20poly1305(pkarrKey(netKey(APP), id2.peerId), fromHex(NONCE)).encrypt(plain)));
const name2 = `_alligator.${pkarrName(id2.peerId)}`;
const good = fromHex(createCases[0]!.payload);
const flip = (b: Uint8Array, i: number) => {
	const c = b.slice();
	c[i]! ^= 1;
	return c;
};

type OpenCase = { what: string; payload: Uint8Array; seed: string; profile: Profile; appKey: string; nowUs: number };
const openCases: OpenCase[] = [
	...createCases.map((c) => ({ what: c.what, payload: fromHex(c.payload), seed: c.seed, profile: c.profile, appKey: c.appKey, nowUs: NOW })),
	{ what: "falscher appKey", payload: good, seed: S2, profile: "classic", appKey: "anderes", nowUs: NOW },
	{ what: "anderer Peer", payload: good, seed: S1, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "Signatur verändert", payload: flip(good, 5), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "Zeitstempel verändert", payload: flip(good, 71), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "Paket verändert", payload: flip(good, good.length - 1), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "genau 5 min voraus", payload: good, seed: S2, profile: "classic", appKey: APP, nowUs: TS - 300_000_000 },
	{ what: "mehr als 5 min voraus", payload: good, seed: S2, profile: "classic", appKey: APP, nowUs: TS - 300_000_001 },
	{ what: "zu kurz", payload: good.subarray(0, 83), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "zu lang", payload: signed(S2, TS, new Uint8Array(1001)), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "kein DNS", payload: signed(S2, TS, new Uint8Array(20)), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT unter anderem Namen", payload: signed(S2, TS, txt(`_andere.${pkarrName(id2.peerId)}`, str(sealedText(encodeValue([id2.peerId, []]))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT mit Klasse 0x8001", payload: signed(S2, TS, txt(name2, str(sealedText(encodeValue([id2.peerId, []]))), 0x8001)), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "Name in Großbuchstaben", payload: signed(S2, TS, txt(name2.toUpperCase(), str(sealedText(encodeValue([id2.peerId, []]))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT-Länge zu groß", payload: signed(S2, TS, txt(name2, concatBytes(Uint8Array.of(9), enc.encode("abc")))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT kein base32", payload: signed(S2, TS, txt(name2, str("!!!!"))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "TXT zu kurz für Nonce und Tag", payload: signed(S2, TS, txt(name2, str(base32Encode(new Uint8Array(27))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "Ticket eines anderen Peers", payload: signed(S2, TS, txt(name2, str(sealedText(encodeValue([idOf(S1, "classic").peerId, []]))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
	{ what: "kein Ticket", payload: signed(S2, TS, txt(name2, str(sealedText(enc.encode("xyz"))))), seed: S2, profile: "classic", appKey: APP, nowUs: NOW },
];
const open = openCases.map((c) => {
	const r = openPkarr(c.payload, idOf(c.seed, c.profile).peerId, netKey(c.appKey), c.nowUs);
	return { what: c.what, seed: c.seed, profile: c.profile, appKey: c.appKey, nowUs: c.nowUs, payload: toHex(c.payload), ...("error" in r ? { error: r.error } : { addrs: r.addrs.map(multiaddrText) }) };
});

const out = { z32, z32Invalid, identity, signable, create: createCases, open };
writeFileSync(process.argv[2] ?? "../vectors/pkarr.json", JSON.stringify(out, null, "\t") + "\n");
for (const c of open) console.log(c.what.padEnd(32), "error" in c ? c.error : `ok ${c.addrs!.length}`);
