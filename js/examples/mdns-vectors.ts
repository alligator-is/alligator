/**
 * Generates vectors/mdns.json (SPEC 2, PLANUNG 4.6):
 *
 *   node examples/mdns-vectors.ts ../spec/vectors/mdns.json
 *
 * - `netKey`: `k_net` from the `appKey`.
 * - `bid`: blinded ID for peer ID (from seed and profile) and day.
 * - `days`: the days a query at `nowMs` names.
 * - `query`: query for a peer at `nowMs` with a fixed ID.
 * - `near`: whether an IP belongs to the LAN of a node with the addresses `own`.
 * - `reply`: a responder's reply to a query (`null` = no reply).
 * - `result`: addresses a searcher reads from a reply (`null` = no matching
 *   reply, `[]` = matching, but no usable address); also a foreign reply with
 *   name compression.
 * - `invalid`: messages that are rejected when read.
 */
import { writeFileSync } from "node:fs";
import { concatBytes, fromHex, toHex } from "../src/bytes.ts";
import { createIdentity, type Profile } from "../src/identity.ts";
import { blindedId, decodeDns, encodeDns, ipBytes, mdnsDays, mdnsInstance, mdnsNear, mdnsQuery, mdnsReply, mdnsResult, netKey } from "../src/mdns.ts";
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
		["other", S2, "classic", DAY],
		[APP, S1, "classic", 0],
		[APP, S1, "classic", 0xffffffff],
	] as const
).map(([appKey, seed, profile, day]) => ({ appKey, seed, profile, day, bid: blindedId(netKey(appKey), peerOf(seed, profile), day) }));

const target = peerOf(S2, "classic");
const H = 3_600_000;
const midnight = DAY * 24 * H;
const days = [midnight + 12 * H, midnight, midnight + H - 1, midnight + H, midnight + 23 * H - 1, midnight + 23 * H, midnight + 24 * H - 1].map((nowMs) => ({ nowMs, days: mdnsDays(nowMs) }));
const queries = [midnight + 12 * H, midnight + 5 * 60_000, midnight + 24 * H - 1].map((nowMs) => {
	const r = mdnsQuery(kNet, target, mdnsDays(nowMs), 0x1234);
	return { appKey: APP, seed: S2, profile: "classic", nowMs, id: 0x1234, names: r.names, hex: toHex(r.bytes) };
});
const q = mdnsQuery(kNet, target, [DAY], 0x1234);
const near = (
	[
		["192.168.1.20", []],
		["10.0.0.1", ["203.0.113.5"]],
		["169.254.7.7", []],
		["127.0.0.1", []],
		["fd00::20", []],
		["203.0.113.77", ["192.168.1.2", "203.0.113.5"]],
		["203.0.114.77", ["203.0.113.5"]],
		["203.0.113.77", []],
		["2001:db8:1:2::77", ["2001:db8:1:2::5"]],
		["2001:db8:1:3::77", ["2001:db8:1:2::5"]],
		["2001:db8:1:2::77", ["203.0.113.5"]],
		["224.0.0.251", ["192.168.1.2"]],
	] as Array<[string, string[]]>
).map(([ip, own]) => ({ ip, own, near: mdnsNear(ipBytes(ip)!, own.map((x) => ipBytes(x)!)) }));

const bidToday = blindedId(kNet, target, DAY);
const bidOther = blindedId(kNet, peerOf(S1, "classic"), DAY);
const ipsLan = ["192.168.1.20", "fd00::20", "fe80::1", "127.0.0.1", "0.0.0.0", "224.0.0.251", "192.168.1.20"];
const raw = (m: Parameters<typeof encodeDns>[0]) => encodeDns(m);
const question = (name: string, type: number, cls: number, flags = 0, id = 7) => raw({ id, flags, questions: [{ name, type, cls }], answers: [], authorities: [], additionals: [] });

// Query with compression: the second question points to "_alligator._tcp.local" of the first
const enc = new TextEncoder();
const label = (s: string) => concatBytes(Uint8Array.of(s.length), enc.encode(s));
const compressedQuery = concatBytes(
	fromHex("000900000002000000000000"),
	label("xxxxxxxx"), label("_alligator"), label("_tcp"), label("local"), Uint8Array.of(0), fromHex("00210001"),
	label(bidToday), fromHex("c015"), fromHex("00218001"),
);

const replyCases: Array<{ what: string; query: Uint8Array; bid: string; port: number; ips: string[]; viaLoopback: boolean }> = [
	{ what: "own query, LAN", query: q.bytes, bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "via loopback", query: q.bytes, bid: bidToday, port: 4100, ips: ["127.0.0.1"], viaLoopback: true },
	{ what: "loopback without loopback query", query: q.bytes, bid: bidToday, port: 4100, ips: ["127.0.0.1", "::1"], viaLoopback: false },
	{ what: "other blinded ID", query: q.bytes, bid: bidOther, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "response instead of query", query: question(mdnsInstance(bidToday), 33, 1, 0x8000), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "Opcode 1", query: question(mdnsInstance(bidToday), 33, 1, 0x0800), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "truncated (TC)", query: question(mdnsInstance(bidToday), 33, 1, 0x0200), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "type ANY without QU", query: question(mdnsInstance(bidToday), 255, 1), bid: bidToday, port: 4100, ips: ["10.0.0.5"], viaLoopback: false },
	{ what: "type TXT", query: question(mdnsInstance(bidToday), 16, 1), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "class CH", query: question(mdnsInstance(bidToday), 33, 3), bid: bidToday, port: 4100, ips: ipsLan, viaLoopback: false },
	{ what: "upper case", query: question(mdnsInstance(bidToday).toUpperCase(), 33, 0x8001), bid: bidToday, port: 4100, ips: ["10.0.0.5"], viaLoopback: false },
	{ what: "compressed", query: compressedQuery, bid: bidToday, port: 65535, ips: ["2001:db8::5"], viaLoopback: false },
	{ what: "no address", query: q.bytes, bid: bidToday, port: 4100, ips: ["0.0.0.0", "fe80::1"], viaLoopback: false },
];
const reply = replyCases.map((c) => {
	const r = mdnsReply(c.query, c.bid, c.port, () => c.ips.map((x) => ipBytes(x)!), c.viaLoopback);
	return { what: c.what, query: toHex(c.query), bid: c.bid, port: c.port, ips: c.ips, viaLoopback: c.viaLoopback, reply: r ? toHex(r) : null };
});

// foreign reply with compression and cache flush: SRV target "Box.local" points to "local"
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
	{ what: "own reply", response: ourReply, id: 0x1234, viaLoopback: false },
	{ what: "wrong ID", response: ourReply, id: 0x1235, viaLoopback: false },
	{ what: "foreign, compressed", response: foreign, id: 0x1234, viaLoopback: false },
	{ what: "loopback address, reply not via loopback", response: fromHex(reply[1]!.reply!), id: 0x1234, viaLoopback: false },
	{ what: "loopback address via loopback", response: fromHex(reply[1]!.reply!), id: 0x1234, viaLoopback: true },
	{ what: "other blinded ID", response: mdnsReply(question(mdnsInstance(bidOther), 33, 1, 0, 0x1234), bidOther, 1, () => [ipBytes("10.0.0.1")!], false)!, id: 0x1234, viaLoopback: false },
	{ what: "query instead of response", response: q.bytes, id: 0x1234, viaLoopback: false },
	{ what: "RCODE 3", response: ourReply.map((x, i) => (i === 3 ? 0x03 : x)), id: 0x1234, viaLoopback: false },
];
const result = resultCases.map((c) => {
	const r = mdnsResult(c.response, c.id, q.names, c.viaLoopback);
	return { what: c.what, response: toHex(c.response), id: c.id, names: q.names, viaLoopback: c.viaLoopback, addrs: r ? r.map(multiaddrText) : null };
});

const invalidCases: Array<[string, string]> = [
	["short header", "00000000000000000000"],
	["question missing", "000000000001000000000000"],
	["pointer forward", "000000000001000000000000c00e00010001" + "00"],
	["pointer to itself", "000000000001000000000000c00c00010001"],
	["label type 0x40", "0000000000010000000000004161000010001"],
	["label past the end", "000000000001000000000000056162"],
	["trailing bytes", "00000000000100000000000001610000010001ff"],
	["A with 5 bytes", "0000840000000001000000000161000001000100000078000501020304" + "05"],
	["AAAA with 4 bytes", "000084000000000100000000016100001c0001000000780004" + "01020304"],
	["SRV too short", "000084000000000100000000016100002100010000007800050000000010"],
	["SRV target past the data", "00008400000000010000000001610000210001000000780007000000001004" + "016200"],
	["data past the end", "0000840000000001000000000161000001000100000078000401"],
	["name too long", "000000000001000000000000" + ("3f" + "61".repeat(63)).repeat(4) + "00" + "00010001"],
];
const invalid = invalidCases.map(([what, hex]) => {
	if (decodeDns(fromHex(hex.length % 2 ? hex + "0" : hex))) throw new Error(`valid: ${what}`);
	return { what, hex: hex.length % 2 ? hex + "0" : hex };
});

// Check: own messages can be read and re-encoded
for (const b of [q.bytes, ourReply]) if (toHex(encodeDns(decodeDns(b)!)) !== toHex(b)) throw new Error("round trip");

const out = { day: DAY, netKey: netKeys, bid: bids, days, query: queries, near, reply, result, invalid };
writeFileSync(process.argv[2] ?? "../spec/vectors/mdns.json", JSON.stringify(out, null, "\t") + "\n");
console.log(`mdns.json: ${bids.length} IDs, ${reply.length} replies, ${result.length} results, ${invalid.length} invalid`);
