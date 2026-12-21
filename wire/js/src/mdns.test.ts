import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fromHex, toHex } from "./bytes.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { blindedId, decodeDns, encodeDns, findMdns, ipBytes, mdnsQuery, mdnsReply, mdnsResult, netKey, serveMdns } from "./mdns.ts";
import { multiaddrText } from "./multiaddr.ts";

const v = JSON.parse(readFileSync(new URL("../../vectors/mdns.json", import.meta.url), "utf8"));
const peerOf = (seed: string, profile: Profile) => createIdentity(fromHex(seed), profile).peerId;

test("Vektoren: k_net, verdeckte ID, Frage", () => {
	for (const c of v.netKey) assert.equal(toHex(netKey(c.appKey)), c.kNet);
	for (const c of v.bid) assert.equal(blindedId(netKey(c.appKey), peerOf(c.seed, c.profile), c.day), c.bid, `${c.appKey} ${c.day}`);
	for (const c of v.query) {
		const q = mdnsQuery(netKey(c.appKey), peerOf(c.seed, c.profile), c.day, c.id);
		assert.equal(toHex(q.bytes), c.hex);
		assert.deepEqual(q.names, c.names);
	}
});

test("Vektoren: Antworten, Ergebnisse, ungültige Nachrichten", () => {
	for (const c of v.reply) {
		const r = mdnsReply(fromHex(c.query), c.bid, c.port, c.ips.map((x: string) => ipBytes(x)!), c.viaLoopback);
		assert.equal(r ? toHex(r) : null, c.reply, c.what);
		if (r) assert.equal(toHex(encodeDns(decodeDns(r)!)), c.reply);
	}
	for (const c of v.result) {
		const r = mdnsResult(fromHex(c.response), c.id, c.names, c.viaLoopback);
		assert.deepEqual(r ? r.map(multiaddrText) : null, c.addrs, c.what);
	}
	for (const c of v.invalid) assert.equal(decodeDns(fromHex(c.hex)), undefined, c.what);
});

test("Suchen über Loopback (Unicast, ohne Multicast)", async () => {
	const peer = peerOf("02".repeat(32), "classic");
	const kNet = netKey("test");
	const r = await serveMdns({ kNet, peer, tcpPort: 4100, ips: () => [ipBytes("127.0.0.1")!, ipBytes("192.168.1.9")!], bind: { host: "127.0.0.1", port: 0 } });
	try {
		const to = { host: "127.0.0.1", port: r.port };
		const found = await findMdns({ kNet, peer, to, timeoutMs: 2000 });
		assert.deepEqual(found.map(multiaddrText), ["/ip4/127.0.0.1/tcp/4100", "/ip4/192.168.1.9/tcp/4100"]);
		// falscher appKey bzw. anderer Peer: keine Antwort
		assert.deepEqual(await findMdns({ kNet: netKey("anders"), peer, to, timeoutMs: 300 }), []);
		assert.deepEqual(await findMdns({ kNet, peer: peerOf("01".repeat(32), "classic"), to, timeoutMs: 300 }), []);
		// Uhr einen Tag zurück beim Sucher: findet über die Nachbartage
		const yesterday = await findMdns({ kNet, peer, to, timeoutMs: 2000, now: () => Date.now() - 86_400_000 });
		assert.equal(yesterday.length, 2);
	} finally {
		r.close();
	}
});
