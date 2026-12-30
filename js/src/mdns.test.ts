import { createSocket, type Socket } from "node:dgram";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fromHex, toHex } from "./bytes.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { type MdnsFindOptions, MDNS_REPLIES_PER_IP, blindedId, decodeDns, encodeDns, findMdns, ipBytes, mdnsDays, mdnsNear, mdnsQuery, mdnsReply, mdnsResult, netKey, serveMdns } from "./mdns.ts";
import { multiaddrText } from "./multiaddr.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/mdns.json", import.meta.url), "utf8"));
const peerOf = (seed: string, profile: Profile) => createIdentity(fromHex(seed), profile).peerId;

/** Searches until the first answer; waits long only for one that must come (PLANUNG CI43). */
function findOne(o: MdnsFindOptions, comes: boolean): Promise<Uint8Array[]> {
	const end = new AbortController();
	return findMdns({ ...o, timeoutMs: comes ? 20_000 : 300, signal: end.signal, found: () => end.abort() });
}

test("vectors: k_net, blinded ID, query", () => {
	for (const c of v.netKey) assert.equal(toHex(netKey(c.appKey)), c.kNet);
	for (const c of v.bid) assert.equal(blindedId(netKey(c.appKey), peerOf(c.seed, c.profile), c.day), c.bid, `${c.appKey} ${c.day}`);
	for (const c of v.days) assert.deepEqual(mdnsDays(c.nowMs), c.days, String(c.nowMs));
	for (const c of v.near) assert.equal(mdnsNear(ipBytes(c.ip)!, c.own.map((x: string) => ipBytes(x)!)), c.near, c.ip);
	for (const c of v.query) {
		const q = mdnsQuery(netKey(c.appKey), peerOf(c.seed, c.profile), mdnsDays(c.nowMs), c.id);
		assert.equal(toHex(q.bytes), c.hex);
		assert.deepEqual(q.names, c.names);
	}
});

test("vectors: answers, results, invalid messages", () => {
	for (const c of v.reply) {
		const r = mdnsReply(fromHex(c.query), c.bid, c.port, () => c.ips.map((x: string) => ipBytes(x)!), c.viaLoopback);
		assert.equal(r ? toHex(r) : null, c.reply, c.what);
		if (r) assert.equal(toHex(encodeDns(decodeDns(r)!)), c.reply);
	}
	for (const c of v.result) {
		const r = mdnsResult(fromHex(c.response), c.id, c.names, c.viaLoopback);
		assert.deepEqual(r ? r.map(multiaddrText) : null, c.addrs, c.what);
	}
	for (const c of v.invalid) assert.equal(decodeDns(fromHex(c.hex)), undefined, c.what);
});

test("search via loopback (unicast, without multicast)", async () => {
	const peer = peerOf("02".repeat(32), "classic");
	const kNet = netKey("test");
	const r = await serveMdns({ kNets: () => [kNet], peer, tcpPort: 4100, ips: () => [ipBytes("127.0.0.1")!, ipBytes("192.168.1.9")!], bind: { host: "127.0.0.1", port: 0 } });
	try {
		const to = { host: "127.0.0.1", port: r.port };
		const found = await findOne({ kNet, peer, to }, true);
		assert.deepEqual(found.map(multiaddrText), ["/ip4/127.0.0.1/tcp/4100", "/ip4/192.168.1.9/tcp/4100"]);
		// wrong appKey or other peer: no answer
		assert.deepEqual(await findOne({ kNet: netKey("other"), peer, to }, false), []);
		assert.deepEqual(await findOne({ kNet, peer: peerOf("01".repeat(32), "classic"), to }, false), []);
	} finally {
		r.close();
	}
});

test("around midnight a clock that is off by a few minutes finds the peer nevertheless", async (t) => {
	const peer = peerOf("02".repeat(32), "classic");
	const kNet = netKey("test");
	const midnight = 20_808 * 86_400_000;
	let node = midnight + 120_000;
	const r = await serveMdns({ kNets: () => [kNet], peer, tcpPort: 4100, ips: () => [ipBytes("127.0.0.1")!], bind: { host: "127.0.0.1", port: 0 }, now: () => node });
	t.after(() => r.close());
	const at = async (now: number, comes: boolean) => (await findOne({ kNet, peer, to: { host: "127.0.0.1", port: r.port }, now: () => now }, comes)).length;
	assert.equal(await at(midnight - 60_000, true), 1);
	node = midnight - 60_000;
	assert.equal(await at(midnight + 120_000, true), 1);
	assert.equal(await at(midnight + 43_200_000, false), 0, "by day only the name of today");
});

test("a false answer that comes first does not hide the real one, and nobody outside the LAN is dialled", async (t) => {
	const peer = peerOf("02".repeat(32), "classic");
	const kNet = netKey("test");
	const answer = (m: Buffer, ip: string, port = 4100) => mdnsReply(new Uint8Array(m), blindedId(kNet, peer, mdnsDays(Date.now())[0]!), port, () => [ipBytes(ip)!], false)!;
	const others: Socket[] = [];
	for (let i = 0; i < 6; i++) others.push(await new Promise<Socket>((ok) => { const s = createSocket("udp4"); s.bind(0, "127.0.0.1", () => ok(s)); }));
	t.after(() => others.forEach((s) => s.close()));
	const s = createSocket("udp4");
	await new Promise<void>((ok) => s.bind(0, "127.0.0.1", ok));
	t.after(() => s.close());
	let script: (m: Buffer, to: (from: Socket, b: Uint8Array) => void) => void = () => {};
	s.on("message", (m, from) => script(m, (sock, b) => sock.send(b, from.port, "127.0.0.1")));
	const to = { host: "127.0.0.1", port: s.address().port };
	const real = "/ip4/192.168.1.9/tcp/4100";
	// ends with the real answer, which always comes last; the deadline is only for a test that fails
	const find = async () => {
		const parts: string[][] = [];
		const end = new AbortController();
		const found = (a: Uint8Array[]) => {
			parts.push(a.map(multiaddrText));
			if (parts.at(-1)!.includes(real)) end.abort();
		};
		const all = await findMdns({ kNet, peer, to, timeoutMs: 20_000, signal: end.signal, found });
		assert.deepEqual(all.map(multiaddrText), parts.flat());
		return parts.flat();
	};
	script = (m, send) => {
		send(others[0]!, answer(m, "10.9.9.9"));
		setTimeout(() => send(s, answer(m, "192.168.1.9")), 50);
	};
	assert.deepEqual(await find(), ["/ip4/10.9.9.9/tcp/4100", real]);
	// one sender counts once, however often it answers
	script = (m, send) => {
		for (let i = 1; i < 9; i++) send(others[0]!, answer(m, `10.9.9.${i}`));
		setTimeout(() => send(s, answer(m, "192.168.1.9")), 50);
	};
	assert.deepEqual(await find(), ["/ip4/10.9.9.1/tcp/4100", real]);
	// an address outside the LAN is dropped and takes no place
	script = (m, send) => {
		for (const o of others) send(o, answer(m, "203.0.113.9"));
		setTimeout(() => send(s, answer(m, "192.168.1.9")), 50);
	};
	assert.deepEqual(await find(), [real]);
	// four senders are enough, it does not wait for the end
	script = (m, send) => others.forEach((o, i) => send(o, answer(m, `10.9.9.${i + 1}`)));
	const began = Date.now();
	assert.equal((await find()).length, 4);
	assert.ok(Date.now() - began < 15_000);
});

test("one that repeats a question gets at most five answers in a second", async (t) => {
	const peer = peerOf("02".repeat(32), "classic");
	const kNet = netKey("test");
	const r = await serveMdns({ kNets: () => [kNet], peer, tcpPort: 4100, ips: () => [ipBytes("127.0.0.1")!], bind: { host: "127.0.0.1", port: 0 }, now: () => 20_808 * 86_400_000 + 43_200_000 });
	t.after(() => r.close());
	const s = createSocket("udp4");
	await new Promise<void>((ok) => s.bind(0, "127.0.0.1", ok));
	t.after(() => s.close());
	let got = 0;
	s.on("message", () => got++);
	const q = mdnsQuery(kNet, peer, [20_808], 7).bytes;
	for (let i = 0; i < 12; i++) s.send(q, r.port, "127.0.0.1");
	const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
	for (const end = Date.now() + 20_000; got < MDNS_REPLIES_PER_IP && Date.now() < end; ) await wait(10);
	await wait(300); // no more than these
	assert.equal(got, MDNS_REPLIES_PER_IP);
});
