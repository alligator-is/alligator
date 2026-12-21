/**
 * Erzeugt vectors/mdns.json (SPEC 2, PLANUNG 4.6):
 *
 *   node examples/mdns-vectors.ts ../vectors/mdns.json
 *
 * - `netKey`: `k_net` aus dem `appKey`.
 * - `bid`: verdeckte ID für Peer-ID (aus Seed und Profil) und Tag.
 * - `query`: Frage nach einem Peer (heute, gestern, morgen) mit fester ID.
 * - `reply`: Antwort eines Responders auf eine Frage (`null` = keine Antwort).
 * - `result`: Adressen, die ein Sucher aus einer Antwort liest (`null` = keine passende
 *   Antwort, `[]` = passend, aber keine nutzbare Adresse); auch eine fremde Antwort mit
 *   Namenskompression.
 * - `invalid`: Nachrichten, die beim Lesen abgelehnt werden.
 */
import { writeFileSync } from "node:fs";
import { concatBytes, fromHex, toHex } from "../src/bytes.ts";
import { createIdentity, type Profile } from "../src/identity.ts";
import { blindedId, decodeDns, encodeDns, ipBytes, mdnsInstance, mdnsQuery, mdnsReply, mdnsResult, netKey } from "../src/mdns.ts";
import { multiaddrText } from "../src/multiaddr.ts";

const DAY = 20_808; // 2026-12-21
const APP = "interop";
const kNet = netKey(APP);
const peerOf = (seed: string, profile: Profile) => createIdentity(fromHex(seed), profile).peerId;
const S1 = "01".repeat(32);
const S2 = "02".repeat(32);

const netKeys = ["interop", "", "ü-netz"].map((appKey) => ({ appKey, kNet: toHex(netKey(appKey)) }));
const bids = (
	[
		[APP, S1, "classic", DAY],
		[APP, S1, "pq", DAY],
		[APP, S2, "classic", DAY],
		[APP, S2, "classic", DAY + 1],
		["anderes", S2, "classic", DAY],
		[APP, S1, "classic", 0],
		[APP, S1, "classic", 0xffffffff],
	] as const
).map(([appKey, seed, profile, day]) => ({ appKey, seed, profile, day, bid: blindedId(netKey(appKey), peerOf(seed, profile), day) }));

const target = peerOf(S2, "classic");
const q = mdnsQuery(kNet, target, DAY, 0x1234);
const queries = [{ appKey: APP, seed: S2, profile: "classic", day: DAY, id: 0x1234, names: q.names, hex: toHex(q.bytes) }];

const bidToday = blindedId(kNet, target, DAY);
const bidOther = blindedId(kNet, peerOf(S1, "classic"), DAY);
const ipsLan = ["192.168.1.20", "fd00::20", "fe80::1", "127.0.0.1", "0.0.0.0", "224.0.0.251", "192.168.1.20"];
const raw = (m: Parameters<typeof encodeDns>[0]) => encodeDns(m);
const question = (name: string, type: number, cls: number, flags = 0, id = 7) => raw({ id, flags, questions: [{ name, type, cls }], answers: [], authorities: [], additionals: [] });

// Frage mit Kompression: zweite Frage zeigt auf „_alligator._tcp.local“ der ersten
const enc = new TextEncoder();
const label = (s: string) => concatBytes(Uint8Array.of(s.length), enc.encode(s));
const compressedQuery = concatBytes(
	fromHex("000900000002000000000000"),
	label("xxxxxxxx"), label("_alligator"), label("_tcp"), label("local"), Uint8Array.of(0), fromHex("00210001"),
	label(bidToday), fromHex("c015"), fromHex("00218001"),
);

const replyCases: Array<{ what: string; query: Uint8Array; bid: string; port: number; ips: string[]; viaLoopback: boolean }> = [
	{ what: "eigene Frage, LAN", query: q.bytes, bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "über Loopback", query: q.bytes, bid: bidToday, port: 4100, ips: ["127.0.0.1"], viaLoopback: true },
	{ what: "Loopback ohne Loopback-Frage", query: q.bytes, bid: bidToday, port: 4100, ips: ["127.0.0.1", "::1"], viaLoopback: false },
	{ what: "andere verdeckte ID", query: q.bytes, bid: bidOther, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "Antwort statt Frage", query: question(mdnsInstance(bidToday), 33, 1, 0x8000), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "Opcode 1", query: question(mdnsInstance(bidToday), 33, 1, 0x0800), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "abgeschnitten (TC)", query: question(mdnsInstance(bidToday), 33, 1, 0x0200), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "Typ ANY ohne QU", query: question(mdnsInstance(bidToday), 255, 1), bid: bidToday, port: 4100, ips: ["10.0.0.5"], viaLoopback: false },
	{ what: "Typ TXT", query: question(mdnsInstance(bidToday), 16, 1), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "Klasse CH", query: question(mdnsInstance(bidToday), 33, 3), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "Großbuchstaben", query: question(mdnsInstance(bidToday).toUpperCase(), 33, 0x8001), bid: bidToday, port: 4100, ips: ["10.0.0.5"], viaLoopback: false },
	{ what: "komprimiert", query: compressedQuery, bid: bidToday, port: 65535, ips: ["2001:db8::5"], viaLoopback: false },
	{ what: "keine Adresse", query: q.bytes, bid: bidToday, port: 4100, ips: ["0.0.0.0", "fe80::1"], viaLoopback: false },
];
const reply = replyCases.map((c) => {
	const r = mdnsReply(c.query, c.bid, c.port, c.ips.map((x) => ipBytes(x)!), c.viaLoopback);
	return { what: c.what, query: toHex(c.query), bid: c.bid, port: c.port, ips: c.ips, viaLoopback: c.viaLoopback, reply: r ? toHex(r) : null };
});

// fremde Antwort mit Kompression und Cache-Flush: SRV-Ziel „Box.local“ zeigt auf „local“
const inst = concatBytes(label(bidToday), label("_alligator"), label("_tcp"));
const localAt = 12 + inst.length;
const srvName = concatBytes(inst, label("local"), Uint8Array.of(0));
const srvHead = fromHex("00218001" + "00000078");
const targetAt = 12 + srvName.length + srvHead.length + 2 + 6;
const srvData = concatBytes(fromHex("00000000" + "1004"), label("Box"), Uint8Array.of(0xc0, localAt));
const ptr = Uint8Array.of(0xc0 | (targetAt >> 8), targetAt & 255);
const foreign = concatBytes(
	fromHex("123484000000000400000000"),
	srvName, srvHead, Uint8Array.of(0, srvData.length), srvData,
	ptr, fromHex("00018001000000780004c0a8011e"),
	ptr, fromHex("001c8001000000780010"), ipBytes("2001:db8::30")!,
	Uint8Array.of(0xc0, 12), fromHex("0010800100000078000100"),
);

const ourReply = fromHex(reply[0]!.reply!);
const resultCases: Array<{ what: string; response: Uint8Array; id: number; viaLoopback: boolean }> = [
	{ what: "eigene Antwort", response: ourReply, id: 0x1234, viaLoopback: false },
	{ what: "falsche ID", response: ourReply, id: 0x1235, viaLoopback: false },
	{ what: "fremd, komprimiert", response: foreign, id: 0x1234, viaLoopback: false },
	{ what: "Loopback-Adresse, Antwort nicht über Loopback", response: fromHex(reply[1]!.reply!), id: 0x1234, viaLoopback: false },
	{ what: "Loopback-Adresse über Loopback", response: fromHex(reply[1]!.reply!), id: 0x1234, viaLoopback: true },
	{ what: "andere verdeckte ID", response: mdnsReply(question(mdnsInstance(bidOther), 33, 1, 0, 0x1234), bidOther, 1, [ipBytes("10.0.0.1")!], false)!, id: 0x1234, viaLoopback: false },
	{ what: "Frage statt Antwort", response: q.bytes, id: 0x1234, viaLoopback: false },
	{ what: "RCODE 3", response: ourReply.map((x, i) => (i === 3 ? 0x03 : x)), id: 0x1234, viaLoopback: false },
];
const result = resultCases.map((c) => {
	const r = mdnsResult(c.response, c.id, q.names, c.viaLoopback);
	return { what: c.what, response: toHex(c.response), id: c.id, names: q.names, viaLoopback: c.viaLoopback, addrs: r ? r.map(multiaddrText) : null };
});

const invalidCases: Array<[string, string]> = [
	["kurzer Kopf", "00000000000000000000"],
	["Frage fehlt", "000000000001000000000000"],
	["Zeiger vorwärts", "000000000001000000000000c00e00010001" + "00"],
	["Zeiger auf sich", "000000000001000000000000c00c00010001"],
	["Label-Typ 0x40", "0000000000010000000000004161000010001"],
	["Label über das Ende", "000000000001000000000000056162"],
	["Rest am Ende", "00000000000100000000000001610000010001ff"],
	["A mit 5 Byte", "0000840000000001000000000161000001000100000078000501020304" + "05"],
	["AAAA mit 4 Byte", "000084000000000100000000016100001c0001000000780004" + "01020304"],
	["SRV zu kurz", "000084000000000100000000016100002100010000007800050000000010"],
	["SRV-Ziel über die Daten", "00008400000000010000000001610000210001000000780007000000001004" + "016200"],
	["Daten über das Ende", "0000840000000001000000000161000001000100000078000401"],
	["Name zu lang", "000000000001000000000000" + ("3f" + "61".repeat(63)).repeat(4) + "00" + "00010001"],
];
const invalid = invalidCases.map(([what, hex]) => {
	if (decodeDns(fromHex(hex.length % 2 ? hex + "0" : hex))) throw new Error(`gültig: ${what}`);
	return { what, hex: hex.length % 2 ? hex + "0" : hex };
});

// Kontrolle: eigene Nachrichten lassen sich lesen und neu codieren
for (const b of [q.bytes, ourReply]) if (toHex(encodeDns(decodeDns(b)!)) !== toHex(b)) throw new Error("Rundweg");

const out = { day: DAY, netKey: netKeys, bid: bids, query: queries, reply, result, invalid };
writeFileSync(process.argv[2] ?? "../vectors/mdns.json", JSON.stringify(out, null, "\t") + "\n");
console.log(`mdns.json: ${bids.length} IDs, ${reply.length} Antworten, ${result.length} Ergebnisse, ${invalid.length} ungültig`);
