// Kept peers and holding without bytes (step 4f.5, PLANUNG VM9, VM10, VM18).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import { openHold } from "./hold.ts";
import { createIdentity, peerIdText, type PeerId } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, goingAway, goawayRpc, GOAWAY, type RpcConn } from "./rpc.ts";
import { nodeCall, nodeConnect, nodeConns, runNode, type RunningNode, type RunOptions } from "./run.ts";
import { openStreamName, streamRecv } from "./stream.ts";
import { ticketText } from "./ticket.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number): PeerId => createIdentity(seed(s), "classic").peerId;
const RIGHTS = ["echo", "admin.status", "admin.peers", "node.relay.reserve"];

async function node(t: T, own: number, json: Record<string, unknown> = {}, opts: RunOptions = {}): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-keep-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	saveHeld(heldDir(join(dir, "node.json")), (await issueToken(root, { holder: peerOf(own), rights: RIGHTS, expires: EXP })) as TokenBundle);
	const limits = { datalogTimeMs: 1000, ...((json.limits as object) ?? {}) };
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], ...json, limits }));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], ...opts });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

const portOf = (n: RunningNode) => Number(n.addresses[0]!.split(":")[1]);
const addrOf = (n: RunningNode) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${portOf(n)}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const live = (n: RunningNode, peer: PeerId): RpcConn | undefined => nodeConns(n, peer).find((c) => !c.closed && !goingAway(c));
const held = (c: RpcConn | undefined) => !!c && [...c.in.values()].some((e) => e.quiet);
const get = (v: unknown, k: string): unknown => (v instanceof Map ? v.get(k) : (v as Record<string, unknown>)[k]);

async function until(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) assert.fail(what);
		await sleep(10);
	}
}

test("a held connection stays open past the other side's idleTimeoutS 1, with no bytes while idle (VM9, VM10)", async (t) => {
	// A closes idle connections after 1 s; both send $ping after 100 ms of silence with open calls
	const a = await node(t, 2, { limits: { idleTimeoutS: 1 } }, { pingAfterMs: 100 });
	const ticket = ticketText({ peerId: a.peerId, addrs: [addrOf(a)] });
	const b = await node(t, 3, { connect: { keep: [ticket] } }, { pingAfterMs: 100 });
	await until("B dials A by itself and holds the connection", () => held(live(a, b.peerId)));
	const ca = live(a, b.peerId)!;
	const cb = live(b, a.peerId)!;
	await sleep(300); // the first messages after the handshake ($manifest, $revocations)
	const sent = [ca.sentMessages, cb.sentMessages];
	await sleep(2500);
	assert.ok(!ca.closed && !cb.closed, "still open after 2.5 s");
	assert.equal(live(a, b.peerId), ca);
	assert.deepEqual([ca.sentMessages, cb.sentMessages], sent, "no message on either side, also no $ping");
	// admin.status and admin.peers of B show the kept peer (VM18)
	const st = await nodeCall(a, b.peerId, "admin.status");
	const keep = get(st, "keep") as unknown[];
	assert.equal(keep.length, 1);
	assert.equal(get(keep[0], "peer"), peerIdText(a.peerId));
	assert.equal(get(keep[0], "state"), "direct");
	const s = await openStreamName(await nodeConnect(a, b.peerId), "admin.peers", [false]);
	const keeps: unknown[] = [];
	for (let x = await streamRecv(s); !x.done; x = await streamRecv(s)) keeps.push(get(x.value, "keep"));
	assert.deepEqual(keeps, [true], "the connection to A is kept");
	// A has no keep: no "keep" in its admin.status
	assert.equal(get(await nodeCall(b, a.peerId, "admin.status"), "keep"), undefined);
});

test("a reservation at a relay sends nothing while idle, also no $ping (12.3)", async (t) => {
	const r = await node(t, 2, { relay: { serve: true } }, { pingAfterMs: 100 });
	const b = await node(t, 3, { relay: { use: [`/ip4/127.0.0.1/tcp/${portOf(r)}/alg-relay/${r.peer}`] } }, { pingAfterMs: 100 });
	await until("B holds its reservation", () => (live(r, b.peerId)?.in.size ?? 0) > 0);
	const cr = live(r, b.peerId)!;
	const cb = live(b, r.peerId)!;
	await sleep(300); // the first messages after the handshake, and the confirmation
	const sent = [cr.sentMessages, cb.sentMessages];
	await sleep(1500);
	assert.ok(cr.in.size === 1 && !cb.closed, "still reserved");
	assert.deepEqual([cr.sentMessages, cb.sentMessages], sent, "no message on either side");
});

test("after the other side stops and starts again the kept connection is back after the waiting time (VM8, VM9)", async (t) => {
	const first = await node(t, 2);
	const port = portOf(first);
	const ticket = ticketText({ peerId: first.peerId, addrs: [addrOf(first)] });
	const b = await node(t, 3, { connect: { keep: [ticket] } }, { random: () => 0.5 });
	await until("kept", () => held(live(first, b.peerId)));
	await first.close();
	await until("lost", () => live(b, first.peerId) === undefined);
	await sleep(500); // meanwhile B tries and waits (1 s, 2 s …)
	const again = await node(t, 2, { listen: [`/ip4/127.0.0.1/tcp/${port}`] });
	await until("back without anyone asking", () => held(live(again, b.peerId)), 10_000);
	assert.equal(await nodeCall(again, b.peerId, "echo", ["back"]), "back");
});

test("a kept peer that takes every connection for a duplicate is dialed once a second, not without pause (4f.8)", async (t) => {
	const a = await node(t, 2);
	const ticket = ticketText({ peerId: a.peerId, addrs: [addrOf(a)] });
	const b = await node(t, 3, { connect: { keep: [ticket] } }, { random: () => 0.5 });
	// two seconds between the first and the third; on a busy computer it may take longer, never less
	const refused: number[] = [];
	for (const end = Date.now() + 20_000; refused.length < 3; await sleep(5)) {
		assert.ok(Date.now() < end, `${refused.length} connections in 20 s`);
		const c = live(a, b.peerId);
		if (!held(c)) continue;
		void goawayRpc(c!, GOAWAY.duplicate);
		refused.push(performance.now());
	}
	const took = refused[2]! - refused[0]!;
	assert.ok(took >= 1500, `three connections in ${took} ms`);
	await until("back", () => held(live(a, b.peerId)));
});

test("a call finds a kept peer by the addresses of its ticket, right after the start and while the loop waits (NA1)", async (t) => {
	const a = await node(t, 2);
	const ticket = ticketText({ peerId: a.peerId, addrs: [addrOf(a)] });
	const b = await node(t, 3, { connect: { keep: [ticket], pkarr: false, lookup: false } }, { random: () => 0.5 });
	assert.equal(await nodeCall(b, a.peerId, "echo", ["start"]), "start");
	await until("held", () => held(live(a, b.peerId)));
	// lost without $goaway: the loop dials again only after 1 s, a call does not wait for it
	closeRpc(live(b, a.peerId)!);
	assert.equal(await nodeCall(b, a.peerId, "echo", ["lost"]), "lost");
});

test("node.conn.hold: one per connection, limits.holds, ends with $goaway (VM10)", async (t) => {
	const a = await node(t, 2, { limits: { holds: 1 } });
	const b = await node(t, 3);
	const c = await node(t, 4);
	const cb = await nodeConnect(b, a.peerId, { addrs: [addrOf(a)] });
	const h = openHold(cb);
	await until("held", () => held(live(a, b.peerId)));
	assert.equal(await openHold(cb).done, "refused", "a second one on the same connection: 429");
	const cc = await nodeConnect(c, a.peerId, { addrs: [addrOf(a)] });
	assert.equal(await openHold(cc).done, "refused", "beyond limits.holds: 429");
	// $goaway ends the hold, so the connection can close
	void goawayRpc(cb, GOAWAY.end);
	assert.equal(await h.done, "ended");
	await cb.done;
	const none = await node(t, 5, { limits: { holds: 0 } });
	const cn = await nodeConnect(b, none.peerId, { addrs: [addrOf(none)] });
	assert.equal(await openHold(cn).done, "refused", "limits.holds 0: none");
});
