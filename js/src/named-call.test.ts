// Calls by the name of a service with several instances (SPEC 11.4, 12.1, PLANUNG SA5).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import { balancedCall, closeBalancer, createBalancer } from "./distribute.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, type PeerId, peerIdText } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { namedBalancer, namedCall } from "./named-call.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { isCallError, type ServiceMethod } from "./rpc-service.ts";
import { namedPeer, namedPeers, nodeConnect, nodeConns, runNode, type RunningNode } from "./run.ts";
import { ticketText } from "./ticket.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;
const same = (p: PeerId, n: RunningNode) => peerIdText(p) === n.peer;

/** A node that answers `who` with its peer ID; with `token` it may call that at every node of this root. */
async function node(t: T, own: number, json: Record<string, unknown> = {}, token = true): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-instances-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	if (token) {
		const expires = new Date(Date.now() + 30 * 86_400_000);
		saveHeld(heldDir(join(dir, "node.json")), (await issueToken(root, { holder: peerOf(own), rights: ["who"], expires })) as TokenBundle);
	}
	const c = { v: 1, seed: "node.seed", appKey: "instances", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], roots: [rootIdText(root.rootId)], local: false, mdns: false, connect: { pkarr: false, lookup: false }, limits: { admissionS: 1 }, ...json };
	writeFileSync(join(dir, "node.json"), JSON.stringify(c));
	const methods: ServiceMethod[] = [{ name: "who", id: 8, describe: { desc: "names the instance", idempotent: true }, handler: (c) => c.node.peer }];
	const n = await runNode(join(dir, "node.json"), { methods });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

const addrOf = (n: RunningNode) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":")[1]}`);
const ticketOf = (n: RunningNode) => ticketText({ peerId: n.peerId, addrs: [addrOf(n)] });

test("calls by name are spread over the instances; one that is down holds nobody up", { timeout: 60_000 }, async (t) => {
	const [a, b] = [await node(t, 1), await node(t, 2)];
	// nobody answers there: the connection does not fail, it never comes about
	const server = createServer((s) => void s.on("error", () => {}));
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => void server.close());
	const silent = ticketText({ peerId: peerOf(9), addrs: [parseMultiaddr(`/ip4/127.0.0.1/tcp/${(server.address() as AddressInfo).port}`)] });
	const c = await node(t, 3, { peers: { who: [ticketOf(a), silent, ticketOf(b)], one: [ticketOf(b)] } });
	assert.deepEqual(namedPeers(c, "who").map(peerIdText), [a.peer, peerIdText(peerOf(9)), b.peer]);
	assert.equal(peerIdText(namedPeer(c, "who")), a.peer);
	const t0 = performance.now();
	const seen = new Set<unknown>();
	for (let i = 0; i < 6; i++) seen.add(await namedCall(c, "who", "who", [], { mode: "roundRobin" }));
	assert.deepEqual([...seen].sort(), [a.peer, b.peer].sort());
	assert.ok(performance.now() - t0 < 8_000, `the silent instance held the calls up: ${performance.now() - t0} ms`);

	// one name, one instance: like nodeCall, with the peer in onChoose
	const chosen: PeerId[] = [];
	assert.equal(await namedCall(c, "one", "who", [], { onChoose: (p) => void chosen.push(p) }), b.peer);
	assert.deepEqual(chosen.map(peerIdText), [b.peer]);
	// needs counts there too: no token of b proves the group
	await assert.rejects(namedCall(c, "one", "who", [], { needs: { must: { groups: [["zone:ch"]] } } }), (e) => isCallError(e, 503) && /zone:ch/.test(e.callMessage ?? ""));
	await assert.rejects(async () => namedCall(c, "nobody", "who"), (e) => isAlligatorError(e, "config"));

	// an instance goes away: the calls go to the other one
	await a.close();
	for (let i = 0; i < 4; i++) assert.equal(await namedCall(c, "who", "who"), b.peer);
	// the balancer is the same for every call, and its connections are those of the node
	const own = namedBalancer(c, "who");
	assert.equal(namedBalancer(c, "who"), own);
	await closeBalancer(own);
	assert.equal(nodeConns(c, b.peerId).length, 1);
	assert.equal(await namedCall(c, "who", "who"), b.peer);
});

test("without a token for the instances the error says so", { timeout: 60_000 }, async (t) => {
	const [a, b] = [await node(t, 1), await node(t, 2)];
	const c = await node(t, 3, { peers: { who: [ticketOf(a), ticketOf(b)] } }, false);
	await assert.rejects(namedCall(c, "who", "who"), (e) => isCallError(e) && /has no token for this peer/.test(e.callMessage ?? ""));
});

test("several calls share the setup of a connection, and closing ends it", { timeout: 30_000 }, async (t) => {
	const [a, c] = [await node(t, 1), await node(t, 3)];
	let dials = 0;
	const dial = (p: PeerId) => (dials++, nodeConnect(c, p, { addrs: [addrOf(a)] }));
	const b = createBalancer({ providers: [a.peerId], dial, only: true });
	const got = await Promise.all([1, 2, 3].map(() => balancedCall(b, "who")));
	assert.deepEqual([got, dials], [[a.peer, a.peer, a.peer], 1]);
	assert.ok(nodeConns(c, a.peerId).every((x) => same(x.peer!, a)));
	await closeBalancer(b);
	assert.equal(nodeConns(c, a.peerId).length, 0);
});
