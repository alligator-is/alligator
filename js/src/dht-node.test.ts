// The DHT in a running node (SPEC 2.4, 11.1, 12.1, PLANUNG DH15, DH17, DH19, DH20): discovery,
// node.dht.info, admin.status, admin.dht.lookup and the privacy methods.
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseAddressRecord } from "./addrrecord.ts";
import type { TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { DHT_CACHE_FILE, dhtOwnAddrs } from "./dht-node.ts";
import { createIdentity, peerIdText, type PeerId } from "./identity.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { isCallError } from "./rpc.ts";
import { nodeCall, nodeConnect, nodeConns, nodeDhtLookup, runNode, type RunningNode, type RunOptions } from "./run.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (n: number): PeerId => createIdentity(seed(n), "classic").peerId;
type Obj = { [k: string]: Value };

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
	for (let i = 0; i < 1500; i++) {
		if (await ok()) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	assert.fail(`not reached: ${what}`);
}

/** A port on 127.0.0.1 that is free for UDP and TCP. */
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

type Made = { n: RunningNode; port: number; dir: string };

/** A node on 127.0.0.1 with the same port for TCP and UDP, which is also its published address. */
async function node(t: TestContext, own: number, dht: unknown, json: Record<string, unknown> = {}, opts: RunOptions = {}): Promise<Made> {
	const port = await freePort();
	const at = `/ip4/127.0.0.1/tcp/${port}`;
	const dir = mkdtempSync(join(tmpdir(), "alligator-dht-node-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	saveHeld(heldDir(join(dir, "node.json")), (await issueToken(root, { holder: peerOf(own), rights: ["echo"], prefixes: ["admin."], expires: EXP })) as TokenBundle);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: [at], announce: [at], mdns: false, local: false, roots: [rootIdText(root.rootId)], connect: { lookup: false }, limits: { datalogTimeMs: 1000 }, adminRemote: true, dht, ...json }));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], dialLoopback: true, dhtTest: { tickMs: 50 }, ...opts });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { n, port, dir };
}

const contactOf = (m: Made) => [`/ip4/127.0.0.1/udp/${m.port}`];
const addrs = (rec: Value) => (rec instanceof Uint8Array ? parseAddressRecord(rec).addrs.map(multiaddrText) : rec);
const callCode = (p: Promise<unknown>) => p.then(() => 0, (e) => (isCallError(e) ? e.callCode : -1));

test("a node that listens only with WebSocket on loopback has its DHT there too (ML13)", async (t) => {
	const a = await node(t, 1, { mode: "server" });
	// only a node on loopback asks a contact there
	await node(t, 2, { mode: "client", bootstrap: contactOf(a) }, { listen: ["/ip4/127.0.0.1/tcp/0/ws"] });
	await until("B is published", async () => (await nodeDhtLookup(a.n, peerOf(2))) !== null);
});

test("a connection only with the peer ID, over the DHT (DH15)", async (t) => {
	const a = await node(t, 1, { mode: "server" });
	const b = await node(t, 2, { mode: "client", bootstrap: contactOf(a) });
	const c = await node(t, 3, { mode: "client", bootstrap: contactOf(a) });
	assert.equal(b.n.dhtPort === b.port, false, "a client takes any port");
	await until("B and C are published", async () => (await nodeDhtLookup(a.n, peerOf(2))) !== null && (await nodeDhtLookup(a.n, peerOf(3))) !== null);
	assert.equal(await nodeCall(c.n, peerOf(2), "echo", ["hello"]), "hello");
	assert.deepEqual(addrs(await nodeDhtLookup(c.n, peerOf(2))), [`/ip4/127.0.0.1/tcp/${b.port}`]);
	assert.equal(await nodeDhtLookup(c.n, peerOf(9)), null);

	const status = (await nodeCall(c.n, peerOf(1), "admin.status")) as Obj;
	const { inbound, ...dht } = status.dht as Obj;
	assert.deepEqual(dht, { mode: "server", state: "alone", contacts: 0, verified: null, stored: 3, published: 0, "weak-key": true });
	assert.ok((inbound as number) > 0);
	assert.deepEqual(addrs(await nodeCall(c.n, peerOf(1), "admin.dht.lookup", [peerOf(2)])), [`/ip4/127.0.0.1/tcp/${b.port}`]);
	assert.equal(await nodeCall(c.n, peerOf(1), "admin.dht.lookup", [peerOf(9)]), null);
	assert.equal(await callCode(nodeCall(c.n, peerOf(1), "admin.dht.lookup", [seed(1)])), 400);
	assert.deepEqual(await nodeCall(c.n, peerOf(1), "node.dht.info"), [a.port, true]);
	assert.deepEqual(await nodeCall(c.n, peerOf(2), "node.dht.info"), [b.n.dhtPort, false]);
});

test("a connected server is a start contact, for both sides (DH17)", async (t) => {
	const a = await node(t, 1, { mode: "server" });
	const b = await node(t, 2, { mode: "server" });
	const c = await node(t, 3, true); // reachability unknown: client
	const state = async (m: Made) => ((await nodeCall(m.n, peerOf(m === a ? 2 : 1), "admin.status")) as Obj).dht as Obj;
	await nodeConnect(b.n, peerOf(1), { addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${a.port}`)] });
	// whoever was dialed has the connection from its first message on
	await until("A has it too", () => nodeConns(a.n, peerOf(2)).length === 1);
	await until("both have each other", async () => (await state(a)).contacts === 1 && (await state(b)).contacts === 1);
	await nodeConnect(a.n, peerOf(3), { addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${c.port}`)] });
	await until("C is in the DHT", async () => addrs(await nodeDhtLookup(b.n, peerOf(3))) !== null);
	assert.equal(((await nodeCall(b.n, peerOf(3), "admin.status")) as Obj)["reach"], "unknown");

	// access and deletion: the contact in the table and in dht.cache (DH20)
	const admin = (name: string) => nodeCall(a.n, peerOf(3), name, [peerOf(1)]) as Promise<Obj>;
	await until("C knows A", async () => ((await admin("admin.privacy.export")).dht as Value[]).length === 1);
	const [entry] = (await admin("admin.privacy.export")).dht as Obj[];
	assert.equal(entry!.address, `127.0.0.1:${a.port}`);
	assert.deepEqual((await admin("admin.privacy.export"))["dht-verify"], [], "nothing is checked without verify");
	assert.equal(((await admin("admin.privacy.delete")).deleted as Obj).dht, 1);
	await c.n.close();
	assert.equal(existsSync(join(c.dir, DHT_CACHE_FILE)), true);
});

test("without dht: no method, no status, no search", async (t) => {
	const a = await node(t, 1, false);
	const b = await node(t, 2, true);
	await nodeConnect(b.n, peerOf(1), { addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${a.port}`)] });
	assert.equal(a.n.dhtPort, undefined);
	assert.equal("dht" in ((await nodeCall(b.n, peerOf(1), "admin.status")) as Obj), false);
	for (const m of ["node.dht.info", "admin.dht.lookup"]) assert.equal(await callCode(nodeCall(b.n, peerOf(1), m, m === "node.dht.info" ? [] : [peerOf(2)])), 404, m);
	await assert.rejects(nodeDhtLookup(a.n, peerOf(2)), { code: "config" });
	assert.equal(existsSync(join(a.dir, DHT_CACHE_FILE)), false);
});

test("published addresses: the own record, in a private network also the interfaces (DH13)", () => {
	const own = [parseMultiaddr("/ip4/203.0.113.5/tcp/4100"), parseMultiaddr("/ip4/192.168.1.5/tcp/4100")];
	const bound = [
		{ host: "192.168.1.5", port: 4100 },
		{ host: "10.0.0.7", port: 4101 },
		{ host: "127.0.0.1", port: 4102 },
		{ host: "203.0.113.9", port: 4103 },
	];
	assert.deepEqual(dhtOwnAddrs(own, bound).map(multiaddrText), ["/ip4/203.0.113.5/tcp/4100", "/ip4/192.168.1.5/tcp/4100", "/ip4/10.0.0.7/tcp/4101"]);
	assert.deepEqual(dhtOwnAddrs(own, []), own);
});
