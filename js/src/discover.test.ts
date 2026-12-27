// Finding addresses (step 4f.3, PLANUNG VM3–VM5, VM22): classes of the race, sources in the
// node (mDNS, $lookup, pkarr), the filter of foreign addresses, and local connections outside
// the rule of 5.2 (finding of 4c.8).
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as tcpConnect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { createAddressBook, createAddressRecord, parseAddressRecord } from "./addrrecord.ts";
import { addrSources, createDialQueue, queueAdd, queueTake, raceFound, RELAY_AFTER_MDNS_MS } from "./discover.ts";
import { createIdentity, peerIdText, type PeerId } from "./identity.ts";
import { findMdns, netKey } from "./mdns.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { servePkarrRelay } from "./pkarr-relay.ts";
import { localConn, relayedConn } from "./pool.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { invokeName, lookupPeer, serveRpc } from "./rpc.ts";
import { nodeCall, nodeConnect, nodeConns, nodeDial, runNode, type RunningNode, type RunOptions } from "./run.ts";
import type { SecureConn } from "./secure.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;
const ma = (s: string) => parseMultiaddr(s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function token(holder: number, rights: string[]): Promise<TokenBundle> {
	return (await issueToken(root, { holder: peerOf(holder), rights, expires: EXP })) as TokenBundle;
}

async function node(t: T, own: number, json: Record<string, unknown> = {}, rights: string[] = ["echo"], opts: RunOptions = {}): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-discover-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	if (rights.length) saveHeld(heldDir(join(dir, "node.json")), await token(own, rights));
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], ...opts });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

const portOf = (n: RunningNode) => Number(n.addresses[0]!.split(":")[1]);
const addrOf = (n: RunningNode) => ma(`/ip4/127.0.0.1/tcp/${portOf(n)}`);

/** A free TCP port on 127.0.0.1 (for `listen` and `announce` with the same port). */
async function freePort(): Promise<number> {
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const p = (s.address() as { port: number }).port;
	await new Promise<void>((r) => s.close(() => r()));
	return p;
}

/** A node whose own record has its loopback address (`announce`). */
async function announced(t: T, own: number, json: Record<string, unknown> = {}, rights: string[] = ["echo"], opts: RunOptions = {}): Promise<RunningNode> {
	const port = await freePort();
	const at = `/ip4/127.0.0.1/tcp/${port}`;
	return node(t, own, { listen: [at], announce: [at], ...json }, rights, opts);
}

/** UDP socket that counts the mDNS questions it gets and never answers. */
async function quietMdns(t: T): Promise<{ to: { host: string; port: number }; count: () => number }> {
	let count = 0;
	const s = createSocket("udp4");
	s.on("message", () => count++);
	await new Promise<void>((r) => s.bind(0, "127.0.0.1", () => r()));
	t.after(() => {
		s.close();
	});
	return { to: { host: "127.0.0.1", port: s.address().port }, count: () => count };
}

const texts = (addrs: (Uint8Array | undefined)[]) => addrs.map((a) => (a ? multiaddrText(a) : "-"));

function drain(q: ReturnType<typeof createDialQueue>): Uint8Array[] {
	const out: Uint8Array[] = [];
	for (let a = queueTake(q); a; a = queueTake(q)) out.push(a);
	return out;
}

const relayOf = (base: string, s: number) => ma(`${base}/alg-relay/${peerIdText(peerOf(s))}`);

test("classes: hints in their order, LAN before public, relays last (VM5)", () => {
	const q = createDialQueue();
	const relay = relayOf("/ip4/198.51.100.9/tcp/4100", 20);
	queueAdd(q, [ma("/ip4/203.0.113.5/tcp/1"), relay, ma("/ip4/192.168.1.5/tcp/2")], false);
	queueAdd(q, [ma("/ip4/203.0.113.9/tcp/9"), ma("/ip4/10.0.0.9/tcp/9")], true);
	queueAdd(q, [ma("/ip4/192.168.1.5/tcp/2")], false); // duplicate
	assert.deepEqual(texts(drain(q)), ["/ip4/203.0.113.9/tcp/9", "/ip4/10.0.0.9/tcp/9", "/ip4/192.168.1.5/tcp/2", "/ip4/203.0.113.5/tcp/1", multiaddrText(relay)]);
});

test("IPv6 first within a class, then IPv4 and IPv6 in turn (VM5, RFC 8305)", () => {
	const q = createDialQueue();
	queueAdd(q, [ma("/ip4/203.0.113.1/tcp/1"), ma("/ip4/203.0.113.2/tcp/1"), ma("/ip6/2001:db8::1/tcp/1"), ma("/ip6/2001:db8::2/tcp/1"), ma("/ip4/203.0.113.3/tcp/1")], false);
	assert.deepEqual(texts(drain(q)), ["/ip6/2001:db8::1/tcp/1", "/ip4/203.0.113.1/tcp/1", "/ip6/2001:db8::2/tcp/1", "/ip4/203.0.113.2/tcp/1", "/ip4/203.0.113.3/tcp/1"]);
});

test("a relay over an open connection comes before other relays (VM5)", () => {
	const open = peerOf(21);
	const q = createDialQueue((r) => toHex(r) === toHex(open));
	const other = relayOf("/ip4/198.51.100.1/tcp/1", 22);
	const mine = relayOf("/ip4/198.51.100.2/tcp/1", 21);
	queueAdd(q, [other, mine], false);
	assert.deepEqual(texts(drain(q)), texts([mine, other]));
});

test("race with supply: a late source joins, a relay waits 500 ms after the first direct (VM5)", async () => {
	const started: [string, number][] = [];
	const t0 = Date.now();
	const late = ma("/ip4/203.0.113.7/tcp/7");
	const relayAddr = relayOf("/ip4/198.51.100.1/tcp/1", 22);
	const fake = { fake: true } as unknown as SecureConn;
	const sc = await raceFound(peerOf(9), {
		hints: [ma("/ip4/203.0.113.1/tcp/1"), relayAddr],
		sources: [async () => (await sleep(100), [late])],
		attempt: async (a) => {
			started.push([multiaddrText(a), Date.now() - t0]);
			await sleep(a === late ? 50 : 2000);
			if (a !== late) throw new Error("slow");
			return fake;
		},
		delayMs: 50,
	});
	assert.equal(sc, fake);
	assert.deepEqual(
		started.map(([a]) => a),
		["/ip4/203.0.113.1/tcp/1", "/ip4/203.0.113.7/tcp/7"],
		"the relay did not start before the late direct one won",
	);
	// nothing found: unreachable at once
	await assert.rejects(raceFound(peerOf(9), { hints: [], sources: [async () => []], attempt: async () => fake }), /no address known/);
});

test("the LAN before the relay: an answer of mDNS that comes a little later still wins", async () => {
	const lan = ma("/ip4/192.168.1.7/tcp/7");
	const relayAddr = relayOf("/ip4/198.51.100.1/tcp/1", 22);
	const [direct, viaRelay] = [{ lan: true }, { relay: true }] as unknown as SecureConn[];
	/** The answer comes after 40 ms; over the relay it takes `relayMs`, in the LAN 20 ms. */
	const race = async (relayMs: number, relayHoldMs?: number) => {
		const started: string[] = [];
		const sc = await raceFound(peerOf(9), {
			hints: [relayAddr],
			sources: [async () => (await sleep(40), [lan])],
			attempt: async (a, signal) => {
				started.push(multiaddrText(a));
				const ended = new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("aborted")), { once: true }));
				await Promise.race([sleep(a === lan ? 20 : relayMs), ended]);
				return a === lan ? direct! : viaRelay!;
			},
			delayMs: 10_000,
			...(relayHoldMs ? { relayHoldMs } : {}),
		});
		return { sc, started };
	};
	// the relay waits for the answer, then for the direct attempt
	const held = await race(1, 5_000);
	assert.equal(held.sc, direct);
	assert.deepEqual(held.started, texts([lan]));
	// it does not wait: then the direct one starts beside it at once, not after `delayMs`
	const beside = await race(2_000);
	assert.equal(beside.sc, direct);
	assert.deepEqual(beside.started, texts([relayAddr, lan]));
	// no answer: the relay starts once the time is over
	const alone = await raceFound(peerOf(9), { hints: [relayAddr], sources: [() => new Promise(() => {})], attempt: async () => viaRelay!, relayHoldMs: 50 });
	assert.equal(alone, viaRelay);
});

test("a record with quic-v1 counts, but such an address is no attempt and holds up no relay", async () => {
	const id = createIdentity(seed(9), "classic");
	const quic = [ma("/ip4/203.0.113.1/udp/1/quic-v1"), relayOf("/ip4/198.51.100.1/udp/1/quic-v1", 21)];
	const [tcp, relayAddr] = [ma("/ip4/203.0.113.1/tcp/1"), relayOf("/ip4/198.51.100.1/tcp/1", 22)];
	const fake = { fake: true } as unknown as SecureConn;
	const race = (addrs: Uint8Array[], started: string[]) => {
		const found = parseAddressRecord(createAddressRecord(id, addrs, 3600, Date.now())).addrs;
		assert.equal(found.length, addrs.length);
		return raceFound(id.peerId, { hints: [], sources: [async () => found], delayMs: 10_000, relayDelayMs: 10_000, attempt: async (a) => (started.push(multiaddrText(a)), fake) });
	};
	for (const want of [tcp, relayAddr]) {
		const started: string[] = [];
		const t0 = Date.now();
		assert.equal(await race([...quic, want], started), fake);
		assert.deepEqual(started, texts([want]));
		assert.ok(Date.now() - t0 < 5000, "waited for an address that nobody dials");
	}
	const started: string[] = [];
	await assert.rejects(race(quic, started), { code: "multiaddr", message: /not dialable/ });
	assert.deepEqual(started, []);
});

test("DHT: the record before the peer moved comes first, the later one joins the race (KU10)", async () => {
	const id = createIdentity(seed(9), "classic");
	const now = Date.now();
	const [old, moved] = [ma("/ip4/203.0.113.1/tcp/1"), ma("/ip4/203.0.113.2/tcp/1")];
	const records = [createAddressRecord(id, [old], 3600, now - 1000), createAddressRecord(id, [moved], 3600, now)];
	const fake = { fake: true } as unknown as SecureConn;
	for (const refused of [false, true]) {
		const started: string[] = [];
		const sources = addrSources({
			book: createAddressBook(),
			now: () => now,
			foreign: (a) => a,
			dht: async (_, { found, signal }) => {
				found(records[0]!);
				await sleep(100);
				found(records[1]!);
				// the search goes on until the race is over
				await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
			},
		});
		const attempt = async (a: Uint8Array, signal: AbortSignal) => {
			started.push(multiaddrText(a));
			if (multiaddrText(a) === multiaddrText(moved)) return fake;
			// nobody is there any more; or somebody who refuses, then nothing runs until the later record
			if (!refused) await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
			throw new Error("gone");
		};
		assert.equal(await raceFound(id.peerId, { hints: [], sources, attempt, delayMs: 20 }), fake);
		assert.deepEqual(started, texts([old, moved]));
	}
});

test("a direct attempt that succeeds after a relay path won is taken late (VM6a)", async () => {
	const direct = ma("/ip4/203.0.113.1/tcp/1");
	const relayAddr = relayOf("/ip4/198.51.100.1/tcp/1", 22);
	const viaRelay = { relay: true } as unknown as SecureConn;
	const late = { direct: true } as unknown as SecureConn;
	let got: SecureConn | undefined;
	const sc = await raceFound(peerOf(9), {
		hints: [direct, relayAddr],
		sources: [],
		// the direct one needs 400 ms, the relay starts 100 ms after it and wins at once
		attempt: async (a) => (a === direct ? (await sleep(400), late) : viaRelay),
		delayMs: 50,
		relayDelayMs: 100,
		late: (x) => (got = x),
	});
	assert.equal(sc, viaRelay, "the relay path wins first");
	await sleep(500);
	assert.equal(got, late, "the direct one still came and was handed over");
});

test("without mdns a node neither answers nor asks (VM22)", async (t) => {
	const counter = await quietMdns(t);
	const a = await node(t, 3, { mdns: undefined }, ["echo"], { mdnsTest: { to: counter.to, timeoutMs: 200 } });
	assert.ok(!a.discovery.includes("mdns"));
	assert.equal(a.mdnsPort, undefined);
	await assert.rejects(nodeConnect(a, peerOf(9)), /no address known/);
	assert.equal(counter.count(), 0, "no question");
});

test("with ask: no new search for the same peer for 10 min after one without answer (VM22)", async (t) => {
	const counter = await quietMdns(t);
	let clock = Date.now();
	const a = await node(t, 3, { mdns: { ask: true } }, ["echo"], { mdnsTest: { to: counter.to, timeoutMs: 200 }, now: () => clock });
	await assert.rejects(nodeConnect(a, peerOf(9)), /no address known/);
	assert.equal(counter.count(), 1);
	clock += 2_000; // past the waiting time after the failed setup (VM8)
	await assert.rejects(nodeConnect(a, peerOf(9)), /no address known/);
	assert.equal(counter.count(), 1, "quiet");
	await assert.rejects(nodeConnect(a, peerOf(10)), /no address known/);
	assert.equal(counter.count(), 2, "another peer is asked");
	clock += 10 * 60_000 + 1;
	await assert.rejects(nodeConnect(a, peerOf(9)), /no address known/);
	assert.equal(counter.count(), 3, "asked again after 10 min");
});

test("a peer found only via mDNS (loopback)", async (t) => {
	const b = await node(t, 2, { mdns: true }, ["echo"], { mdnsTest: { bind: { host: "127.0.0.1", port: 0 } } });
	assert.ok(b.mdnsPort);
	const a = await node(t, 3, { mdns: true }, ["echo"], { mdnsTest: { to: { host: "127.0.0.1", port: b.mdnsPort! } } });
	assert.equal(await nodeCall(a, b.peerId, "echo", ["lan"]), "lan");
});

test("with several addresses mDNS names the port of the first, as in Go and Rust (DU13)", async (t) => {
	const listen = ["/ip4/127.0.0.1/tcp/0", `/ip4/127.0.0.1/tcp/${await freePort()}`];
	const b = await node(t, 2, { mdns: true, listen }, ["echo"], { mdnsTest: { bind: { host: "127.0.0.1", port: 0 } } });
	assert.equal(b.addresses.length, 2);
	const found = await findMdns({ kNet: netKey("test"), peer: b.peerId, to: { host: "127.0.0.1", port: b.mdnsPort! } });
	assert.deepEqual(found.map(multiaddrText), [`/ip4/127.0.0.1/tcp/${portOf(b)}`]);
});

test("a peer found only via $lookup at a connected peer; its foreign loopback address only with dialLoopback", async (t) => {
	const b = await announced(t, 2);
	const c = await node(t, 4, {}, ["echo"]);
	const a = await node(t, 3, {}, ["echo", "$lookup"], { dialLoopback: true });
	const plain = await node(t, 5, {}, ["echo", "$lookup"]);
	await nodeDial(c, b.peerId, [addrOf(b)]); // C knows B
	await nodeDial(a, c.peerId, [addrOf(c)]);
	await nodeDial(plain, c.peerId, [addrOf(c)]);
	// without dialLoopback the record comes, but its loopback address is not dialed (SPEC 2)
	await assert.rejects(nodeConnect(plain, b.peerId), /no address known/);
	assert.equal(nodeConns(plain, b.peerId).length, 0);
	assert.equal(await nodeCall(a, b.peerId, "echo", ["via lookup"]), "via lookup");
});

test("with \"connect\": false the manager searches nothing, only the application's hints (VM19)", async (t) => {
	const b = await announced(t, 2);
	const c = await node(t, 4, {}, ["echo"]);
	const off = await node(t, 6, { connect: false }, ["echo", "$lookup"], { dialLoopback: true });
	await nodeDial(c, b.peerId, [addrOf(b)]); // C knows B
	await nodeDial(off, c.peerId, [addrOf(c)]);
	await assert.rejects(nodeConnect(off, b.peerId), /no address known/);
	assert.equal(await nodeCall(off, b.peerId, "echo", ["hint"], { addrs: [addrOf(b)] }), "hint");
});

test("a peer found only via pkarr (test relay on loopback)", async (t) => {
	const relay = await servePkarrRelay({ host: "127.0.0.1", port: 0 });
	t.after(() => relay.close());
	const url = `http://127.0.0.1:${relay.port}`;
	const b = await announced(t, 2, { pkarr: [url] });
	const a = await node(t, 3, { pkarr: [url] }, ["echo"], { dialLoopback: true });
	assert.equal(await nodeCall(a, b.peerId, "echo", ["pkarr"]), "pkarr");
	// with connect.pkarr false it is not asked
	const off = await node(t, 5, { pkarr: [url], connect: { pkarr: false } }, ["echo"], { dialLoopback: true });
	await assert.rejects(nodeConnect(off, b.peerId), /no address known/);
	// a relay behind the proxy of the node (3.1): the entry goes there and comes from there
	const far = { pkarr: ["http://pkarr.example"], proxy: url };
	const c = await announced(t, 7, far);
	const d = await node(t, 8, far, ["echo"], { dialLoopback: true });
	assert.equal(await nodeCall(d, c.peerId, "echo", ["proxy"]), "proxy");
});

/** TCP proxy in front of a node that connects only after `delayMs`. */
async function slowProxy(t: T, n: RunningNode, delayMs: number): Promise<Uint8Array> {
	const socks = new Set<Socket>();
	const server = createServer((s) => {
		socks.add(s);
		s.pause();
		setTimeout(() => {
			const up = tcpConnect(portOf(n), "127.0.0.1");
			socks.add(up);
			s.pipe(up).pipe(s);
			s.resume();
			s.on("error", () => up.destroy());
			up.on("error", () => s.destroy());
		}, delayMs);
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const s of socks) s.destroy();
		server.close();
	});
	return ma(`/ip4/127.0.0.1/tcp/${(server.address() as { port: number }).port}`);
}

test("a relay path loses against a direct one that needs 300 ms (VM5)", async (t) => {
	const r = await node(t, 20, { relay: { serve: true } }, []);
	const relayAddr = `/ip4/127.0.0.1/tcp/${portOf(r)}/alg-relay/${r.peer}`;
	const b = await node(t, 0x31, { relay: { use: [relayAddr] } }, ["node.relay.reserve", "node.relay.accept", "echo"]);
	const a = await node(t, 0x32, {}, ["node.relay.connect", "echo"]);
	// the reservation holds once B is reachable over the relay
	for (let i = 0; ; i++) {
		try {
			const probe = await nodeDial(await node(t, 0x33, {}, ["node.relay.connect"]), b.peerId, [ma(relayAddr)]);
			probe.sc.socket.destroy();
			break;
		} catch (e) {
			if (i > 100) throw e;
			await sleep(50);
		}
	}
	const slow = await slowProxy(t, b, 300);
	const c = await nodeConnect(a, b.peerId, { addrs: [ma(relayAddr), slow] });
	assert.equal(relayedConn(c), false, "the direct one wins");
	await sleep(300);
	assert.ok(nodeConns(b, a.peerId).every((x) => !relayedConn(x)), "no attempt over the relay reached B");
	// a node that asks by mDNS waits a little for the answer before it takes the relay
	const quiet = await quietMdns(t);
	const d = await node(t, 0x34, { mdns: { ask: true } }, ["node.relay.connect", "echo"], { mdnsTest: { to: quiet.to } });
	const t0 = performance.now();
	assert.ok(relayedConn(await nodeConnect(d, b.peerId, { addrs: [ma(relayAddr)] })));
	assert.ok(performance.now() - t0 >= RELAY_AFTER_MDNS_MS - 2, "waited for mDNS");
});

test("a local connection stays next to a network one of the same peer (finding of 4c.8)", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-local-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = process.platform === "win32" ? `\\\\.\\pipe\\alligator-test-${process.pid}-${Date.now()}` : join(dir, "n.sock");
	const n = await node(t, 2, { local: path, mode: "open" }, []);
	const app = createIdentity(seed(3), "classic");
	const hs = { profile: "classic" as const, appKey: "test", seed: seed(3), remote: n.peerId };
	const hello = { features: 1n, tokenRefs: [] };
	// over the local transport every call is allowed (11.1); over the network the own record
	const local = serveRpc(await connectHello({ path }, hs, hello), undefined, {});
	assert.equal(await invokeName(local, "echo", ["local"]), "local");
	const net = serveRpc(await connectHello({ host: "127.0.0.1", port: portOf(n) }, hs, hello), undefined, {});
	assert.equal((await lookupPeer(net, n.peerId)).length, 1);
	await sleep(300);
	assert.equal(await invokeName(local, "echo", ["local again"]), "local again", "the local one is not drained");
	assert.equal((await lookupPeer(net, n.peerId)).length, 1);
	const conns = nodeConns(n, app.peerId);
	assert.equal(conns.length, 2);
	assert.equal(conns.filter(localConn).length, 1);
	local.sc.socket.destroy();
	net.sc.socket.destroy();
});
