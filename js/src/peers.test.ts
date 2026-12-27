// Other nodes by name: `peers` in node.json (SPEC 11.4, PLANUNG PF5) and namedPeer.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import { createNodeSlot, methodWithNode, noNode } from "./call-node.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, peerIdText, type PeerId } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, loadHeld, saveHeld } from "./node.ts";
import { type Call, isCallError, type ServiceMethod } from "./rpc-service.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { heldFor } from "./invites.ts";
import { namedPeer, nodeCall, nodeConnect, nodeConns, renewInvites, runNode, type RunningNode } from "./run.ts";
import { ticketText } from "./ticket.ts";
import { tokenRef } from "./token.ts";
import { toHex } from "./bytes.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;

const methods: ServiceMethod[] = [
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	// calls `echo` at the peer with this name
	{ name: "ask", id: 9, handler: (c) => nodeCall(c.node, namedPeer(c.node, String(c.args[0])), "echo", [c.node.peer]) },
];

/** A node with a token for `echo` and `ask` at every node of this root, bound to the node `boundTo` if given. */
async function node(t: T, own: number, json: Record<string, unknown> = {}, boundTo?: number): Promise<RunningNode & { dir: string }> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-named-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	const held = heldDir(join(dir, "node.json"));
	const token = (await issueToken(root, { holder: peerOf(own), rights: ["echo", "ask", "admin.config.get"], expires: EXP })) as TokenBundle;
	saveHeld(held, token);
	if (boundTo !== undefined) writeFileSync(join(held, `${toHex(tokenRef(token.token))}.from`), `${peerIdText(peerOf(boundTo))} 1\n`);
	writeFileSync(
		join(dir, "node.json"),
		JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, limits: { datalogTimeMs: 1000 }, roots: [rootIdText(root.rootId)], ...json }),
	);
	const n = await runNode(join(dir, "node.json"), { methods });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { ...n, dir };
}

const addrOf = (n: RunningNode) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${n.addresses[0]!.split(":")[1]}`);
const DEAD = parseMultiaddr("/ip4/127.0.0.1/tcp/1");
const ticket = (n: RunningNode, addrs = [addrOf(n)]) => ticketText({ peerId: n.peerId, addrs });

test("a name leads to the peer, the addresses of its ticket are hints of every connection", async (t) => {
	const b = await node(t, 3);
	// "connect": false searches nothing: only hints lead there
	const a = await node(t, 2, { connect: false, peers: { images: ticket(b), later: peerIdText(peerOf(9)) } });
	assert.deepEqual(namedPeer(a, "images"), b.peerId);
	assert.deepEqual(namedPeer(a, "later"), peerOf(9));
	assert.equal(await nodeCall(a, namedPeer(a, "images"), "echo", ["hi"]), "hi");
	// a peer ID without addresses is a name, nothing more
	await assert.rejects(nodeConnect(a, namedPeer(a, "later")), (e) => isAlligatorError(e, "unreachable"));
	for (const name of ["video", "constructor", "__proto__", ""]) assert.throws(() => namedPeer(a, name), (e) => isAlligatorError(e, "config") && e.message.includes(`"${name}"`));
	// shown by admin.config.get
	const cfg = (await nodeCall(b, a.peerId, "admin.config.get")) as Record<string, unknown>;
	assert.deepEqual({ ...(cfg.peers as object) }, { images: ticket(b), later: peerIdText(peerOf(9)) });
});

test("a handler calls another service with the node of its call (SA1)", async (t) => {
	const b = await node(t, 3);
	const a = await node(t, 2, { connect: false, peers: { images: ticket(b) } });
	assert.equal(await nodeCall(b, a.peerId, "ask", ["images"], { addrs: [addrOf(a)] }), a.peer);
	await assert.rejects(nodeCall(b, a.peerId, "ask", ["video"]), (e) => isCallError(e, 500));
});

test("a call that comes during the start waits for the node, an aborted one does not run (SA1)", async () => {
	const slot = createNodeSlot();
	const seen: unknown[] = [];
	const m = methodWithNode({ name: "x", id: 8, handler: (c) => (seen.push(c.node), "done") }, slot);
	const call = { peer: undefined, method: "x", args: [], conn: {} as Call["conn"], get node() { return noNode(); } };
	const gone = new AbortController();
	const waiting = Promise.resolve(m.handler!(call, new AbortController().signal));
	const aborted = Promise.resolve(m.handler!(call, gone.signal));
	gone.abort();
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(seen.length, 0);
	const n = { peer: "n" } as RunningNode;
	slot.set(n);
	assert.equal(await waiting, "done");
	await assert.rejects(aborted, { name: "AbortError" });
	assert.equal(m.handler!(call, gone.signal), "done", "at once from now on");
	assert.deepEqual(seen, [n, n]);
	// without a node: runNode failed, or the service runs without it
	const failed = createNodeSlot();
	failed.set(undefined);
	await assert.rejects(async () => methodWithNode({ name: "y", id: 9, handler: (c) => c.node.peer }, failed).handler!(call, new AbortController().signal), (e) => isAlligatorError(e, "config"));
});

test("given addresses come first, the stored ones after them; both count for the waiting time", async (t) => {
	const b = await node(t, 3);
	const a = await node(t, 2, { connect: false, peers: { images: ticket(b), gone: ticketText({ peerId: peerOf(9), addrs: [DEAD] }) } });
	const c = await nodeConnect(a, b.peerId, { addrs: [DEAD] });
	assert.equal(nodeConns(a, b.peerId)[0], c);
	await assert.rejects(nodeConnect(a, peerOf(9)));
	await assert.rejects(nodeConnect(a, peerOf(9)), (e) => isAlligatorError(e, "backoff"));
	await assert.rejects(nodeConnect(a, peerOf(9), { addrs: [DEAD] }), (e) => isAlligatorError(e, "backoff"), "no new address");
});

test("two names for one peer: the addresses of both; a kept peer uses them as well", async (t) => {
	const b = await node(t, 3);
	const a = await node(t, 2, { connect: { keep: [peerIdText(b.peerId)], pkarr: false, lookup: false }, peers: { x: ticket(b, [DEAD]), y: ticket(b) } });
	for (const end = Date.now() + 8000; !nodeConns(a, b.peerId).length; await new Promise((r) => setTimeout(r, 10))) assert.ok(Date.now() < end, "kept over an address from peers");
	assert.deepEqual(namedPeer(a, "x"), namedPeer(a, "y"));
});

test("the own peer ID is an error at the start", async (t) => {
	await assert.rejects(node(t, 2, { peers: { b: peerIdText(peerOf(3)), me: peerIdText(peerOf(2)) } }), /^Error: peers\.me: the own peer ID/);
});

test("a token bound with .from but without .root goes only to that peer and is not renewed (11.4)", async (t) => {
	const b = await node(t, 3);
	const a = await node(t, 2, { peers: { images: ticket(b) } }, 3);
	const path = join(a.dir, "node.json");
	const held = loadHeld(heldDir(path));
	assert.equal(held.length, 1);
	const setup = { path, held } as Parameters<typeof heldFor>[0];
	assert.deepEqual([heldFor(setup, peerOf(3)).length, heldFor(setup, peerOf(4)).length], [1, 0]);
	assert.equal(await nodeCall(a, namedPeer(a, "images"), "echo", [1]), 1);
	assert.equal(await renewInvites(a, EXP.getTime() - 1000), 0);
	assert.equal(loadHeld(heldDir(path)).length, 1);
});
