import assert from "node:assert/strict";
import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { toHex } from "./bytes.ts";
import { createDhtEntry, dhtNodeId, dhtPacketKey, dhtTarget, type DhtEntry } from "./dht-entry.ts";
import { createDhtAnswer, decodeDhtMessage, encodeDhtAnswer, encodeDhtRequest, openDhtPacket, sealDhtPacket, type DhtQuery, type DhtSender } from "./dht-message.ts";
import { closeDht, DHT_KEEP_STORE_MS, DHT_SOLICITED_MS, DHT_PINGS_LATER, dhtAsk, dhtForget, dhtHint, dhtListenIps, dhtPingLater, dhtStatus, startDht, type DhtService, type DhtServiceOptions } from "./dht-service.ts";
import { createIdentity, type Identity } from "./identity.ts";
import { ipBytes, netKey } from "./mdns.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { runNode, type RunningNode } from "./run.ts";

const kNet = netKey("dht-test");
const idOf = (n: number): Identity => createIdentity(new Uint8Array(32).fill(n), "classic");
const LOOP = ipBytes("127.0.0.1")!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

async function until(what: string, ok: () => boolean): Promise<void> {
	for (let i = 0; i < 1500; i++) {
		if (ok()) return;
		await sleep(20);
	}
	assert.fail(`not reached: ${what}`);
}

/** A service on 127.0.0.1; it ends with the test. */
async function start(t: TestContext, n: number, o: Partial<DhtServiceOptions> = {}): Promise<DhtService> {
	const s = await startDht({ identity: idOf(n), kNet, ips: ["127.0.0.1"], port: 0, server: () => true, tcpPort: 4100 + n, scope: "public", perSubnet: 2, ...o });
	t.after(() => closeDht(s));
	return s;
}

const at = (s: DhtService) => ({ ip: LOOP, port: s.port, peerId: s.options.identity.peerId });
const contact = (s: DhtService) => ({ ip: LOOP, port: s.port, peerId: s.options.identity.peerId });
const peersOf = (list: { peerId: Uint8Array }[]) => list.map((c) => toHex(c.peerId)).sort();
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

function entryOf(n: number, nowMs = Date.now()): { entry: DhtEntry; target: Uint8Array } {
	const entry = createDhtEntry(idOf(n), kNet, [parseMultiaddr("/ip4/192.0.2.1/tcp/4100")], 3600, nowMs, Math.floor(nowMs / 86_400_000), random(12));
	return { entry, target: dhtTarget(entry.blindKey) };
}

/** A bare socket that sees every packet. */
async function wire(t: TestContext, port = 0): Promise<{ socket: Socket; port: number; got: Uint8Array[] }> {
	const socket = createSocket("udp4");
	const got: Uint8Array[] = [];
	socket.on("message", (b) => got.push(new Uint8Array(b)));
	socket.on("error", () => {});
	socket.bind(port, "127.0.0.1");
	await once(socket, "listening");
	t.after(() => socket.close());
	return { socket, port: socket.address().port, got };
}

function requestPacket(query: DhtQuery, o: { t?: number; key?: Uint8Array; sender?: DhtSender | null } = {}): Uint8Array {
	const message = encodeDhtRequest({ txid: random(8), t: o.t ?? Math.floor(Date.now() / 1000), query, sender: o.sender ?? null });
	return sealDhtPacket(dhtPacketKey(o.key ?? kNet), message, random(12));
}

test("three nodes find each other and answer every request", async (t) => {
	const [a, b, c] = [await start(t, 1), await start(t, 2), await start(t, 3)];
	// A and C know only B; B learns both from their requests, A and C each other from its answers
	dhtHint(a, contact(b));
	dhtHint(c, contact(b));
	await until("B knows A and C", () => dhtStatus(b).contacts === 2);
	const pong = await dhtAsk(a, at(b), { kind: "ping" });
	assert.deepEqual(pong.reply, { kind: "ping", observed: { ip: LOOP, port: a.port }, tcpPort: 4102 });
	assert.deepEqual(pong.peerId, idOf(2).peerId);
	const nodes = await dhtAsk(a, at(b), { kind: "find_node", target: dhtNodeId(kNet, idOf(3).peerId) });
	assert.ok(nodes.reply.kind === "find_node" && "contacts" in nodes.reply);
	assert.deepEqual(peersOf(nodes.reply.contacts), peersOf([idOf(1), idOf(3)]));
	assert.deepEqual(nodes.reply.contacts[0], contact(c), "closest first");
	await until("A knows C, C knows A", () => dhtStatus(a).contacts === 2 && dhtStatus(c).contacts === 2);
	assert.equal(a.table.buckets.flatMap((x) => x.contacts).find((x) => x.node.port === b.port)!.node.tcpPort, 4102, "TCP port from the pong, kept after find_node");

	const { entry, target } = entryOf(9);
	const before = await dhtAsk(c, at(b), { kind: "find_value", target });
	assert.ok(before.reply.kind === "find_value" && "contacts" in before.reply && before.reply.contacts.length === 2);
	assert.deepEqual((await dhtAsk(a, at(b), { kind: "store", entry })).reply, { kind: "store", result: "ok" });
	assert.deepEqual((await dhtAsk(a, at(b), { kind: "store", entry })).reply, { kind: "store", result: "known" });
	assert.deepEqual((await dhtAsk(c, at(b), { kind: "find_value", target })).reply, { kind: "find_value", entry });
	const forged = { ...entry, seq: entry.seq + 1 };
	assert.deepEqual((await dhtAsk(a, at(b), { kind: "store", entry: forged })).reply, { kind: "store", result: "invalid" });
	assert.equal(dhtStatus(b).stored, 1);
});

test("a client asks without a name, answers nothing and stores nothing", async (t) => {
	let server = false;
	let ms = 0;
	const a = await start(t, 1, { server: () => server, clock: () => ms });
	const b = await start(t, 2);
	const { entry } = entryOf(9);
	assert.equal((await dhtAsk(a, at(b), { kind: "ping" })).reply.kind, "ping");
	assert.equal(dhtStatus(a).contacts, 1);
	await sleep(100);
	assert.equal(dhtStatus(b).contacts, 0, "B does not learn of a client");
	await assert.rejects(dhtAsk({ ...b, options: { ...b.options, timeoutMs: 300 } }, at(a), { kind: "ping" }), code("dht-timeout"));
	server = true;
	assert.deepEqual((await dhtAsk(b, at(a), { kind: "store", entry })).reply, { kind: "store", result: "ok" });
	assert.equal(dhtStatus(a).stored, 1);
	// a short time as client, e.g. after a network change (DU10): nothing goes out, nothing is lost
	server = false;
	assert.deepEqual(dhtStatus(a), { server: false, port: a.port, contacts: 1, verified: null, stored: 1, inbound: 0 });
	await assert.rejects(dhtAsk({ ...b, options: { ...b.options, timeoutMs: 300 } }, at(a), { kind: "find_value", target: dhtTarget(entry.blindKey) }), code("dht-timeout"));
	ms += DHT_KEEP_STORE_MS - 1;
	assert.equal(dhtStatus(a).stored, 1);
	server = true;
	const found = (await dhtAsk(b, at(a), { kind: "find_value", target: dhtTarget(entry.blindKey) })).reply;
	assert.ok("entry" in found, "back in time");
	server = false;
	assert.equal(dhtStatus(a).stored, 1);
	ms += DHT_KEEP_STORE_MS;
	assert.equal(dhtStatus(a).stored, 0, "forgotten as client");
});

test("counts the requests nobody expects (DH19)", async (t) => {
	let ms = 0;
	const [a, b] = [await start(t, 1, { clock: () => ms }), await start(t, 2, { server: () => false })];
	const w = await wire(t);
	const inbound = () => dhtStatus(a).inbound;
	await dhtAsk(b, at(a), { kind: "ping" });
	assert.equal(inbound(), 1);
	// a packet that gets no answer does not count
	w.socket.send(requestPacket({ kind: "ping" }, { key: netKey("other") }), a.port, "127.0.0.1");
	// whom A has asked itself may come through a firewall
	await assert.rejects(dhtAsk({ ...a, options: { ...a.options, timeoutMs: 50 } }, { ip: LOOP, port: b.port }, { kind: "ping" }), code("dht-timeout"));
	await dhtAsk(b, at(a), { kind: "ping" });
	assert.equal(inbound(), 1);
	ms += DHT_SOLICITED_MS;
	await dhtAsk(b, at(a), { kind: "ping" });
	assert.equal(inbound(), 2);
	ms = 3_600_000 - 1;
	assert.equal(inbound(), 2);
	ms++;
	assert.equal(inbound(), 1, "only the last hour");
});

test("no answer to foreign, old, repeated and broken packets", async (t) => {
	const s = await start(t, 1);
	const w = await wire(t);
	const now = Math.floor(Date.now() / 1000);
	const ping: DhtQuery = { kind: "ping" };
	const first = requestPacket(ping);
	w.socket.send(first, s.port, "127.0.0.1");
	await until("an answer", () => w.got.length === 1);
	const answer = encodeDhtAnswer(createDhtAnswer(idOf(3), random(100), random(8), { kind: "store", result: "ok" }));
	const silent: [string, Uint8Array][] = [
		["repeated", first],
		["wrong appKey", requestPacket(ping, { key: netKey("other") })],
		["too old", requestPacket(ping, { t: now - 62 })],
		["from the future", requestPacket(ping, { t: now + 62 })],
		["changed byte", requestPacket(ping).map((b, i) => (i === 100 ? b ^ 1 : b))],
		["wrong size", requestPacket(ping).subarray(0, 255)],
		["larger than the buffer of the others", new Uint8Array(4000)],
		["empty", new Uint8Array(0)],
		["an answer nobody asked for", sealDhtPacket(dhtPacketKey(kNet), answer, random(12))],
	];
	for (const [, p] of silent) w.socket.send(p, s.port, "127.0.0.1");
	await sleep(400);
	assert.equal(w.got.length, 1, "one of them got an answer");
	w.socket.send(requestPacket(ping, { t: now - 50 }), s.port, "127.0.0.1");
	await until("still answers", () => w.got.length === 2);
});

test("what is sent begins with two bits 0; whoever receives accepts any nonce", async (t) => {
	const s = await start(t, 1, { limits: { requestsPerIp: 1000 } });
	const w = await wire(t);
	for (let i = 0; i < 64; i++) void dhtAsk(s, { ip: LOOP, port: w.port }, { kind: "ping" }).catch(() => {});
	await until("64 requests", () => w.got.length === 64);
	const message = () => encodeDhtRequest({ txid: random(8), t: Math.floor(Date.now() / 1000), query: { kind: "ping" }, sender: null });
	for (let i = 0; i < 64; i++) {
		const nonce = random(12);
		nonce[0]! |= [0x40, 0x80, 0xc0][i % 3]!;
		w.socket.send(sealDhtPacket(dhtPacketKey(kNet), message(), nonce), s.port, "127.0.0.1");
	}
	await until("64 answers", () => w.got.length === 128);
	assert.deepEqual(w.got.filter((p) => p[0]! > 0x3f).length, 0);
	assert.ok(new Set(w.got.map((p) => toHex(p.subarray(0, 12)))).size === 128, "the rest stays random");
});

test("an answer has at most three times the size of its request", async (t) => {
	const s = await start(t, 1);
	const w = await wire(t);
	const { entry, target } = entryOf(9);
	const queries: DhtQuery[] = [{ kind: "ping" }, { kind: "find_node", target }, { kind: "store", entry }, { kind: "find_value", target }];
	for (const [i, q] of queries.entries()) {
		const p = requestPacket(q);
		w.socket.send(p, s.port, "127.0.0.1");
		await until(q.kind, () => w.got.length === i + 1);
		assert.ok(w.got[i]!.length <= 3 * p.length, `${q.kind}: ${p.length} → ${w.got[i]!.length}`);
	}
	assert.deepEqual(w.got.map((b) => b.length), [256, 1232, 256, 1232]);
});

test("limits per IP: requests per second, store per minute", async (t) => {
	let clock = 10_000;
	const s = await start(t, 1, { clock: () => clock, limits: { requestsPerIp: 3, storesPerIp: 1 } });
	const w = await wire(t);
	for (let i = 0; i < 6; i++) w.socket.send(requestPacket({ kind: "ping" }), s.port, "127.0.0.1");
	await sleep(400);
	assert.equal(w.got.length, 3);
	const results: string[] = [];
	const b = await start(t, 2, { server: () => false });
	for (const n of [8, 9]) {
		clock += 1000;
		const r = await dhtAsk(b, at(s), { kind: "store", entry: entryOf(n).entry });
		results.push(r.reply.kind === "store" ? r.reply.result : "?");
	}
	clock += 60_000;
	const r = await dhtAsk(b, at(s), { kind: "store", entry: entryOf(9).entry });
	assert.deepEqual([...results, r.reply.kind === "store" && r.reply.result], ["ok", "full", "ok"]);
});

test("one open ping per contact, at most 20 per second", async (t) => {
	const s = await start(t, 1, { clock: () => 10_000, timeoutMs: 60_000 });
	const w = await wire(t);
	const one = { peerId: idOf(50).peerId, ip: LOOP, port: w.port };
	for (let i = 0; i < 5; i++) dhtHint(s, one);
	await until("a ping", () => w.got.length > 0);
	await sleep(200);
	assert.equal(w.got.length, 1);
	for (let n = 60; n < 90; n++) dhtHint(s, { ...one, peerId: idOf(n).peerId });
	await sleep(400);
	assert.equal(w.got.length, 20);
});

test("a ping that the limit puts off waits and goes out later; at most 64 wait", async (t) => {
	let clock = 10_000;
	const s = await start(t, 1, { clock: () => clock, timeoutMs: 60_000 });
	const w = await wire(t);
	const hint = (n: number) => dhtHint(s, { peerId: idOf(n).peerId, ip: LOOP, port: w.port });
	const sent = async (n: number) => {
		await until(`${n} pings`, () => w.got.length >= n);
		await sleep(200);
		assert.equal(w.got.length, n);
	};
	for (let n = 60; n < 90; n++) hint(n);
	hint(89); // named again: it still waits once
	await sent(20);
	assert.equal(s.later.size, 10);
	dhtPingLater(s); // the second is not over
	await sent(20);
	assert.equal(s.later.size, 10);
	assert.equal(dhtForget(s, idOf(89).peerId), false);
	assert.equal(s.later.size, 9, "whoever is deleted waits no longer");
	clock += 1000;
	dhtPingLater(s);
	await sent(29);
	assert.equal(s.later.size, 0);
	for (let n = 100; n < 200; n++) hint(n);
	assert.equal(s.later.size, DHT_PINGS_LATER);
});

test("only the node that was asked can answer; what is wrong counts as no answer", async (t) => {
	const s = await start(t, 1, { timeoutMs: 700 });
	const w = await wire(t);
	const other = await wire(t);
	const k = dhtPacketKey(kNet);
	const answer = (packet: Uint8Array, signer: number, kind: "ping" | "store" = "ping", request?: Uint8Array) => {
		const raw = openDhtPacket(k, packet);
		const m = decodeDhtMessage(raw);
		assert.ok("request" in m);
		const reply = kind === "ping" ? ({ kind, observed: { ip: LOOP, port: 1 }, tcpPort: null } as const) : ({ kind, result: "ok" } as const);
		return createDhtAnswer(idOf(signer), request ?? raw, m.request.txid, reply);
	};
	const send = (from: Socket, a: Parameters<typeof encodeDhtAnswer>[0]) => from.send(sealDhtPacket(k, encodeDhtAnswer(a), random(12)), s.port, "127.0.0.1");
	const ask = async (reply: (packet: Uint8Array) => void, peer: number | null = 5) => {
		const n = w.got.length;
		const r = dhtAsk(s, { ip: LOOP, port: w.port, ...(peer ? { peerId: idOf(peer).peerId } : {}) }, { kind: "ping" }).then(
			(a) => toHex(a.peerId),
			(e: { code: string }) => e.code,
		);
		await until("the request", () => w.got.length > n);
		reply(w.got[n]!);
		return r;
	};
	assert.equal(await ask((p) => send(w.socket, answer(p, 6))), "dht-answer", "signed by another peer");
	assert.equal(await ask((p) => send(w.socket, { ...answer(p, 6), peerId: idOf(5).peerId })), "dht-answer", "wrong signature");
	assert.equal(await ask((p) => send(w.socket, answer(p, 5, "store"))), "dht-answer", "answer to another question");
	const elsewhere = (p: Uint8Array) => {
		const m = decodeDhtMessage(openDhtPacket(k, p));
		assert.ok("request" in m);
		return encodeDhtRequest({ ...m.request, query: { kind: "find_node", target: random(32) } });
	};
	assert.equal(await ask((p) => send(w.socket, answer(p, 5, "ping", elsewhere(p)))), "dht-answer", "signed for another request with the same txid");
	assert.equal(await ask((p) => send(other.socket, answer(p, 5))), "dht-timeout", "from another address");
	assert.equal(dhtStatus(s).contacts, 0);
	assert.equal(await ask((p) => send(w.socket, answer(p, 5))), toHex(idOf(5).peerId));
	assert.equal(await ask((p) => send(w.socket, answer(p, 6)), null), toHex(idOf(6).peerId), "without a peer ID anybody");
	assert.equal(dhtStatus(s).contacts, 2);
	for (let i = 0; i < 3; i++) assert.equal(await ask(() => {}), "dht-timeout");
	assert.equal(dhtStatus(s).contacts, 1, "out after three unanswered requests");
});

test("a closed port does not end the service", async (t) => {
	const s = await start(t, 1, { timeoutMs: 200 });
	const b = await start(t, 2);
	const gone = await start(t, 3);
	await closeDht(gone);
	await assert.rejects(dhtAsk(s, at(gone), { kind: "ping" }), code("dht-timeout"));
	assert.equal((await dhtAsk(s, at(b), { kind: "ping" })).reply.kind, "ping");
	await assert.rejects(dhtAsk(s, { ip: ipBytes("2001:db8::1")!, port: 4100 }, { kind: "ping" }), code("dht-address"));
	const open = dhtAsk(s, at(gone), { kind: "ping" });
	await closeDht(s);
	await assert.rejects(open, code("dht-closed"));
	await assert.rejects(dhtAsk(s, at(b), { kind: "ping" }), code("dht-closed"));
});

test("addresses of the sockets", () => {
	assert.deepEqual(dhtListenIps([]), []);
	assert.deepEqual(dhtListenIps(["192.0.2.1", "192.0.2.1", "2001:db8::1"]), ["192.0.2.1", "2001:db8::1"]);
	assert.deepEqual(dhtListenIps(["192.0.2.1", "0.0.0.0", "2001:db8::1"]), ["0.0.0.0", "2001:db8::1"]);
	assert.deepEqual(dhtListenIps(["::", "127.0.0.1", "::1"]), ["::", "127.0.0.1"]);
	assert.deepEqual(dhtListenIps(["::ffff:192.0.2.1", "192.0.2.1"]), ["192.0.2.1"]);
});

/**
 * A port that is free for TCP and for UDP: the two have different ones, and Windows keeps whole
 * ranges for itself (`netsh int ipv4 show excludedportrange udp`).
 */
async function freePort(): Promise<number> {
	for (;;) {
		const u = createSocket("udp4");
		u.bind(0, "127.0.0.1");
		await once(u, "listening");
		const { port } = u.address();
		const s = createServer();
		const ok = await new Promise<boolean>((r) => s.once("error", () => r(false)).listen(port, "127.0.0.1", () => r(true)));
		await Promise.all([new Promise<void>((r) => u.close(() => r())), new Promise<void>((r) => s.close(() => r()))]);
		if (ok) return port;
	}
}

/** Runs a node from a node.json with these settings. */
async function run(t: TestContext, extra: object): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alg-dht-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "node.json");
	writeFileSync(file, JSON.stringify({ v: 1, seed: "node.seed", appKey: "dht-test", profile: "classic", listen: [`/ip4/127.0.0.1/tcp/${await freePort()}`], mdns: false, local: false, ...extra }));
	const n = await runNode(file);
	t.after(() => n.close());
	return n;
}
const tcpPort = (n: RunningNode) => Number(n.addresses[0]!.split(":").at(-1));

/** Can the port be bound? Then nobody has it. */
const free = (port: number) =>
	new Promise<boolean>((resolve) => {
		const s = createSocket("udp4");
		s.once("error", () => s.close(() => resolve(false)));
		s.bind({ port, address: "127.0.0.1", exclusive: true }, () => s.close(() => resolve(true)));
	});

test("a node with dht answers on the UDP port with the number of its TCP port, and stops", async (t) => {
	const n = await run(t, { dht: { mode: "server" } });
	assert.deepEqual([n.dhtPort, n.dhtPortTaken, n.discovery], [tcpPort(n), undefined, ["dht"]]);
	const a = await start(t, 1);
	const to = { ip: LOOP, port: n.dhtPort!, peerId: n.peerId };
	const pong = await dhtAsk(a, to, { kind: "ping" });
	assert.deepEqual(pong.reply, { kind: "ping", observed: { ip: LOOP, port: a.port }, tcpPort: tcpPort(n) });
	assert.equal(await free(n.dhtPort!), false);
	await n.close();
	assert.equal(await free(n.dhtPort!), true);
});

test("without dht no UDP socket", async (t) => {
	const udp = () => process.getActiveResourcesInfo().filter((x) => x.startsWith("UDP")).length;
	await until("the sockets of the tests before are gone", () => udp() === 0);
	for (const extra of [{}, { dht: false }]) {
		const n = await run(t, extra);
		assert.deepEqual([n.dhtPort, n.discovery, udp()], [undefined, [], 0]);
		assert.equal(await free(tcpPort(n)), true);
	}
	await run(t, { dht: true });
	assert.equal(udp(), 1, "with dht there is one");
});

test("role and port from node.json", async (t) => {
	const a = await start(t, 1, { timeoutMs: 300 });
	const ask = (n: RunningNode) => dhtAsk(a, { ip: LOOP, port: n.dhtPort!, peerId: n.peerId }, { kind: "ping" }).then(() => "server", (e: { code: string }) => e.code);
	const auto = await run(t, { dht: true });
	assert.deepEqual([auto.dhtPort, await ask(auto)], [tcpPort(auto), "dht-timeout"], "auto: client while the reachability is not known");
	assert.equal(await ask(await run(t, { dht: { scope: "lan" } })), "server", "auto in a private network");
	const client = await run(t, { dht: { mode: "client", port: 65535 } });
	assert.notEqual(client.dhtPort, 65535, "a client takes any port");
	assert.equal(await ask(client), "dht-timeout");
	await assert.rejects(run(t, { listen: [], dht: { mode: "server" } }), /"dht.port".*"listen"/);
});

test("a port that is not available", async (t) => {
	// TCP and UDP have ports of their own: hold the UDP one, then give the node this TCP port
	const w = await wire(t, await freePort());
	const listen = [`/ip4/127.0.0.1/tcp/${w.port}`];
	const n = await run(t, { listen, dht: { mode: "server" } });
	assert.equal(n.dhtPortTaken, w.port);
	assert.notEqual(n.dhtPort, w.port);
	const a = await start(t, 1);
	assert.equal((await dhtAsk(a, { ip: LOOP, port: n.dhtPort!, peerId: n.peerId }, { kind: "ping" })).reply.kind, "ping");
	await n.close();
	await assert.rejects(run(t, { listen, dht: { mode: "server", port: w.port } }), new RegExp(`UDP port ${w.port} is not available`));
});
