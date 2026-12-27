/**
 * What this library does with QUIC (SPEC 3.2), which it does not have: it reads the addresses and the
 * settings, says so at the start of a node that is to listen there, and takes the other addresses of a
 * peer or a relay.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createIdentity, peerIdText } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { transportOf } from "./pool.ts";
import { relayUses } from "./relayuse.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { nodeCall, nodeConnect, nodeConns, runNode, type RunningNode } from "./run.ts";
import type { TokenBundle } from "./token.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const peerOf = (s: number) => createIdentity(seed(s), "classic").peerId;

async function start(t: TestContext, own: number, json: Record<string, unknown>, rights: string[] = ["echo"]): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-quic-"));
	let n: RunningNode | undefined;
	t.after(async () => {
		await n?.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const path = join(dir, "node.json");
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	saveHeld(heldDir(path), (await issueToken(root, { holder: peerOf(own), rights, expires: new Date(Date.now() + 86_400_000) })) as TokenBundle);
	writeFileSync(path, JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	n = await runNode(path, { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }] });
	return n;
}

const tcpOf = (n: RunningNode) => `/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":")[1]}`;

async function until(what: string, ok: () => boolean | Promise<boolean>): Promise<void> {
	for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await ok()) return;
	assert.fail(`not in 10 s: ${what}`);
}

test("a node that is to be reached over QUIC does not start", async (t) => {
	const quic = "/ip4/127.0.0.1/udp/4100/quic-v1";
	const relay = `${quic}/alg-relay/${peerIdText(peerOf(5))}`;
	for (const json of [{ listen: ["/ip4/127.0.0.1/tcp/0", quic] }, { announce: [quic] }, { relay: { use: [relay] } }])
		await assert.rejects(start(t, 2, json), { code: "config", message: /has no QUIC \(SPEC 3\.2\)/ });
	// others reach it through a relay that has QUIC
	await start(t, 2, { announce: [relay], connect: { quic: true } });
});

test("it takes the TCP address of a peer and leaves out the one for QUIC", async (t) => {
	const a = await start(t, 2, {});
	const b = await start(t, 3, { listen: ["/ip4/127.0.0.1/tcp/0/ws"] });
	const c = await nodeConnect(b, a.peerId, { addrs: [parseMultiaddr("/ip4/127.0.0.1/udp/1/quic-v1"), parseMultiaddr(tcpOf(a))] });
	assert.equal(transportOf(c), "tcp");
	const ws = await nodeConnect(await start(t, 4, {}), b.peerId, { addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${new URL(b.webSockets[0]!).port}/ws`)] });
	assert.equal(transportOf(ws), "ws");
	const peers = nodeConns(b, a.peerId).map(transportOf);
	assert.deepEqual(peers, ["tcp"]);
	await until("the other side says so, too", () => nodeConns(b, peerOf(4)).some((x) => transportOf(x) === "ws"));
});

test("addresses of one relay belong together", () => {
	const at = (addr: string, s: number) => parseMultiaddr(`${addr}/alg-relay/${peerIdText(peerOf(s))}`);
	const uses = relayUses([at("/ip4/192.0.2.1/udp/1/quic-v1", 5), at("/ip4/192.0.2.2/tcp/1", 6), at("/ip4/192.0.2.1/tcp/1", 5)]);
	assert.deepEqual(uses.map((u) => u.index), [[0, 2], [1]]);
	assert.deepEqual(uses[0]!.bases, [parseMultiaddr("/ip4/192.0.2.1/udp/1/quic-v1"), parseMultiaddr("/ip4/192.0.2.1/tcp/1")]);
});

test("a relay with several addresses holds one reservation, also when one of them never answers", async (t) => {
	const mute = createServer(() => {});
	await new Promise<void>((r) => mute.listen(0, "127.0.0.1", r));
	t.after(() => mute.close());
	const r = await start(t, 1, { relay: { serve: true } });
	const over = (base: string) => `${base}/alg-relay/${r.peer}`;
	const use = [over(`/ip4/127.0.0.1/tcp/${(mute.address() as { port: number }).port}`), over("/ip4/127.0.0.1/udp/1/quic-v1"), over(tcpOf(r))];
	const b = await start(t, 31, { listen: [], relay: { use } }, ["node.relay.reserve", "node.relay.accept", "echo"]);
	const a = await start(t, 32, { listen: [], connect: { punch: false } }, ["node.relay.connect", "echo"]);
	await until("B has a reservation", () => nodeConns(r, b.peerId).length === 1);
	const t0 = Date.now();
	await until("A reaches B", () => nodeConnect(a, b.peerId, { addrs: use.map(parseMultiaddr) }).then(() => true, () => false));
	assert.ok(Date.now() - t0 < 5000, "it does not wait for the address that never answers");
	assert.equal(transportOf(nodeConns(a, b.peerId)[0]!), "relay");
	assert.equal(await nodeCall(a, b.peerId, "echo", ["hi"]), "hi");
	await new Promise((res) => setTimeout(res, 300));
	assert.equal(nodeConns(r, b.peerId).length, 1, "one connection, one reservation");
});
