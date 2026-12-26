import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { parseAddressRecord } from "./addrrecord.ts";
import { dhtBootstrapTarget } from "./config-dht.ts";
import {
	createDhtEntry,
	decodeDhtEntry,
	DHT_MAX_RECORD_LEN,
	DHT_SEALED_RECORD_LEN,
	type DhtEntry,
	dhtBlindKey,
	dhtNodeId,
	dhtPacketKey,
	dhtRecordKey,
	dhtTarget,
	encodeDhtEntry,
	openDhtEntry,
	verifyDhtEntry,
} from "./dht-entry.ts";
import {
	createDhtAnswer,
	decodeDhtMessage,
	DHT_MAX_CONTACTS,
	DHT_PACKET,
	type DhtContact,
	type DhtMessage,
	type DhtQuery,
	type DhtReply,
	encodeDhtAnswer,
	encodeDhtRequest,
	openDhtPacket,
	sealDhtPacket,
	verifyDhtAnswer,
} from "./dht-message.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, parsePeerId, peerIdProfile, peerIdText, type Profile } from "./identity.ts";
import { netKey } from "./mdns.ts";
import { parseMultiaddr } from "./multiaddr.ts";

type Bad = Array<{ name: string; hex: string }>;
type Vectors = {
	derived: Array<{ name: string; peer_id: string; app_key: string; day: number; k_net: string; packet_key: string; node_id: string; blind_key: string; target: string; record_key: string }>;
	entries: Array<{ name: string; seed: string; profile: Profile; app_key: string; addrs: string[]; ttl: number; now: number; day: number; nonce: string; kept: number; exp: number; record: string; hex: string }>;
	opened: Array<{ name: string; hex: string; app_key: string; peer_id: string; day: number; now: number; verifies: boolean; result: string }>;
	bad_entries: Bad;
	packet_key: string;
	messages: Array<{ name: string; seed?: string; to?: string; hex: string; nonce: string; packet: string; request?: unknown; answer?: unknown }>;
	bad_signatures: Array<{ name: string; to: string; hex: string }>;
	bad_messages: Bad;
	bad_packets: Bad;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/dht.json", import.meta.url), "utf8")) as Vectors;
const code = (c: string) => (e: unknown) => isAlligatorError(e, c);

test("DHT: derived keys and IDs", () => {
	for (const x of v.derived) {
		const peer = parsePeerId(fromHex(x.peer_id));
		const k = netKey(x.app_key);
		const blind = dhtBlindKey(k, peer, x.day);
		assert.deepEqual(
			[k, dhtPacketKey(k), dhtNodeId(k, peer), blind, dhtTarget(blind), dhtRecordKey(k, peer, x.day)].map(toHex),
			[x.k_net, x.packet_key, x.node_id, x.blind_key, x.target, x.record_key],
			x.name,
		);
	}
	assert.ok(v.derived.length >= 5);
});

test("DHT: entries", () => {
	for (const x of v.entries) {
		const id = createIdentity(fromHex(x.seed), x.profile);
		const k = netKey(x.app_key);
		const e = createDhtEntry(id, k, x.addrs.map(parseMultiaddr), x.ttl, x.now, x.day, fromHex(x.nonce));
		assert.equal(toHex(encodeDhtEntry(e)), x.hex, x.name);
		assert.deepEqual([e.seq, e.exp], [x.now, x.exp], x.name);
		const o = openDhtEntry(e, k, id.peerId, x.day, x.now);
		assert.ok("record" in o, x.name);
		assert.equal(toHex(o.record), x.record, x.name);
		assert.ok(o.record.length <= DHT_MAX_RECORD_LEN, x.name);
		assert.equal(parseAddressRecord(o.record).addrs.length, x.kept, x.name);
	}
	for (const x of v.opened) {
		const e = decodeDhtEntry(fromHex(x.hex));
		assert.equal(toHex(encodeDhtEntry(e)), x.hex, x.name);
		assert.equal(verifyDhtEntry(e), x.verifies, x.name);
		const o = openDhtEntry(e, netKey(x.app_key), parsePeerId(fromHex(x.peer_id)), x.day, x.now);
		assert.equal("error" in o ? o.error : "", x.result, x.name);
	}
	for (const x of v.bad_entries) assert.throws(() => decodeDhtEntry(fromHex(x.hex)), code("dht-entry"), x.name);
	assert.ok(v.entries.length >= 5 && v.opened.length >= 20 && v.bad_entries.length >= 15);
});

test("DHT: entries that cannot be made", () => {
	const id = createIdentity(new Uint8Array(32).fill(1), "pq");
	const k = netKey("x");
	const nonce = new Uint8Array(12);
	const now = 20810 * 86_400_000;
	assert.throws(() => createDhtEntry(id, k, [parseMultiaddr("/ip4/203.0.113.7/udp/4100")], 7200, now, 20810, nonce), code("multiaddr"));
	assert.throws(() => createDhtEntry(id, k, [], 7200, now, 20810, new Uint8Array(11)), code("dht-entry"));
	assert.throws(() => createDhtEntry(id, k, [], 0, now, 20810, nonce), (e) => isAlligatorError(e));
	// the day has been over for more than an hour
	assert.throws(() => createDhtEntry(id, k, [], 7200, now + 3_600_001, 20809, nonce), code("dht-entry"));
});

const entryHex = (e: DhtEntry) => toHex(encodeDhtEntry(e));

/** A message in the form of dht.json. */
function json(m: DhtMessage): unknown {
	if ("request" in m) {
		const { txid, t, query: q, sender } = m.request;
		const query = q.kind === "store" ? { kind: q.kind, entry: entryHex(q.entry) } : "target" in q ? { kind: q.kind, target: toHex(q.target) } : { kind: q.kind };
		return { txid: toHex(txid), t, query, sender: sender && { peer_id: toHex(sender.peerId), tcp_port: sender.tcpPort } };
	}
	const { txid, reply: r, peerId, sig } = m.answer;
	let reply: unknown = r;
	if (r.kind === "ping") reply = { kind: r.kind, observed: { ip: toHex(r.observed.ip), port: r.observed.port }, tcp_port: r.tcpPort };
	else if ("contacts" in r) reply = { kind: r.kind, contacts: r.contacts.map((c) => ({ peer_id: toHex(c.peerId), ip: toHex(c.ip), port: c.port })) };
	else if ("entry" in r) reply = { kind: r.kind, entry: entryHex(r.entry) };
	return { txid: toHex(txid), peer_id: toHex(peerId), sig: toHex(sig), reply };
}

test("DHT: messages and packets", () => {
	const key = fromHex(v.packet_key);
	for (const x of v.messages) {
		const b = fromHex(x.hex);
		const m = decodeDhtMessage(b);
		assert.deepEqual(json(m), x.request ?? x.answer, x.name);
		if ("request" in m) assert.equal(toHex(encodeDhtRequest(m.request)), x.hex, x.name);
		else {
			const to = fromHex(x.to!);
			assert.ok(verifyDhtAnswer(to, m.answer), x.name);
			const id = createIdentity(fromHex(x.seed!), peerIdProfile(m.answer.peerId));
			assert.equal(toHex(encodeDhtAnswer(createDhtAnswer(id, to, m.answer.txid, m.answer.reply))), x.hex, x.name);
		}
		const p = sealDhtPacket(key, b, fromHex(x.nonce));
		assert.equal(toHex(p), x.packet, x.name);
		assert.equal(toHex(openDhtPacket(key, p)), x.hex, x.name);
	}
	for (const x of v.bad_signatures) {
		const m = decodeDhtMessage(fromHex(x.hex));
		assert.ok("answer" in m && !verifyDhtAnswer(fromHex(x.to), m.answer), x.name);
	}
	for (const x of v.bad_messages) assert.throws(() => decodeDhtMessage(fromHex(x.hex)), code("dht-message"), x.name);
	for (const x of v.bad_packets) assert.throws(() => openDhtPacket(key, fromHex(x.hex)), code("dht-packet"), x.name);
	assert.ok(v.messages.length >= 15 && v.bad_signatures.length >= 5 && v.bad_messages.length >= 40 && v.bad_packets.length >= 15);
});

test("DHT: the largest messages fit, and an answer is at most three times the request", () => {
	const id = createIdentity(new Uint8Array(32).fill(1), "pq");
	const [key, txid, nonce, target] = [32, 8, 12, 32].map((n) => crypto.getRandomValues(new Uint8Array(n))) as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
	const max = Number.MAX_SAFE_INTEGER;
	const entry: DhtEntry = { blindKey: new Uint8Array(32), seq: max, exp: max, ct: new Uint8Array(DHT_SEALED_RECORD_LEN), sig: new Uint8Array(64) };
	const ip = new Uint8Array(16).fill(0x20, 0, 1);
	const contacts: DhtContact[] = Array.from({ length: DHT_MAX_CONTACTS }, () => ({ peerId: id.peerId, ip, port: 65535 }));
	const { small, medium, large } = DHT_PACKET;
	const cases: Array<[DhtQuery, number, DhtReply[], number]> = [
		[{ kind: "ping" }, small, [{ kind: "ping", observed: { ip, port: 65535 }, tcpPort: 65535 }], small],
		[{ kind: "find_node", target }, medium, [{ kind: "find_node", contacts }], large],
		[{ kind: "find_value", target }, medium, [{ kind: "find_value", contacts }, { kind: "find_value", entry }], large],
		[{ kind: "store", entry }, large, [{ kind: "store", result: "full" }], small],
	];
	for (const [query, size, replies, answer] of cases) {
		const request = encodeDhtRequest({ txid, t: max, query, sender: { peerId: id.peerId, tcpPort: 65535 } });
		const p = sealDhtPacket(key, request, nonce);
		assert.equal(p.length, size, query.kind);
		for (const r of replies) assert.equal(sealDhtPacket(key, encodeDhtAnswer(createDhtAnswer(id, request, txid, r)), nonce).length, answer, r.kind);
		assert.ok(answer <= 3 * size);
	}
	assert.equal(DHT_SEALED_RECORD_LEN, 798);
	assert.throws(() => encodeDhtAnswer(createDhtAnswer(id, target, txid, { kind: "find_node", contacts: [...contacts, contacts[0]!] })), code("dht-message"));
});

test("DHT: start contacts", () => {
	const { peerId } = createIdentity(new Uint8Array(32).fill(1), "pq");
	const peer = peerIdText(peerId);
	const target = (s: string) => dhtBootstrapTarget(parseMultiaddr(s));
	assert.deepEqual(target("/ip4/203.0.113.7/udp/4100"), { network: "udp", host: "203.0.113.7", port: 4100 });
	assert.deepEqual(target(`/ip6/2001:db8::7/udp/1/alg-dht/${peer}`), { network: "udp", host: "2001:db8::7", port: 1, peerId });
	assert.deepEqual(target("/dns/dht.example.org/udp/65535"), { network: "udp", host: "dht.example.org", port: 65535 });
	assert.deepEqual(target("/dns4/dht.example.org/udp/4100"), { network: "udp4", host: "dht.example.org", port: 4100 });
	assert.deepEqual(target("/dns6/dht.example.org/udp/4100"), { network: "udp6", host: "dht.example.org", port: 4100 });
	for (const s of ["/ip4/203.0.113.7/udp/0", "/ip4/203.0.113.7/tcp/4100", "/ip4/203.0.113.7/tcp/4100/udp/4100", "/ip4/203.0.113.7/udp/4100/tcp/4100", `/udp/4100/alg-dht/${peer}`, "/udp/4100", "/unix/udp/4100"])
		assert.throws(() => target(s), code("multiaddr"), s);
});
