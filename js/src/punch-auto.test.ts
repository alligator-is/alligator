// Direct instead of relay (step 4f.6, PLANUNG VM6a, VM7): the manager starts hole punching by
// itself over a relay, only the initiator, and waits 30 min to 24 h after failures.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TokenBundle } from "./authorizer.ts";
import type { PeerState } from "./connmgr.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import { heldDir, saveHeld } from "./node.ts";
import { relayedConn } from "./pool.ts";
import { punchAllowed, punchFailed, punchNetChanged, punchSucceeded, punchWaitDelay, type PunchWait } from "./punch-wait.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { goingAway } from "./rpc.ts";
import { nodeConnect, nodeConns, runNode, type RunningNode } from "./run.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const MIN = 60_000;
const H = 60 * MIN;
const token = async (own: number, rights: string[]): Promise<TokenBundle> => (await issueToken(root, { holder: createIdentity(seed(own), "classic").peerId, rights, expires: EXP })) as TokenBundle;

async function node(t: T, own: number, json: Record<string, unknown>, rights: string[], onPeer?: (p: PeerId, s: PeerState) => void): Promise<RunningNode> {
	const dir = mkdtempSync(join(tmpdir(), "alligator-autopunch-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	if (rights.length) saveHeld(heldDir(join(dir, "node.json")), await token(own, rights));
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }], ...(onPeer ? { onPeer } : {}) });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const live = (n: RunningNode, peer: PeerId) => nodeConns(n, peer).filter((c) => !c.closed && !goingAway(c));

async function until(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
	for (const end = Date.now() + ms; !cond(); ) {
		if (Date.now() > end) assert.fail(what);
		await sleep(10);
	}
}

/** R serves the relay, B (seed 41) is reachable through it; A knows only B's relay address. */
async function viaRelay(t: T, aJson: Record<string, unknown>, onA: (p: PeerId, s: PeerState) => void, onB: (p: PeerId, s: PeerState) => void) {
	const r = await node(t, 40, { relay: { serve: true } }, []);
	const relayAddr = `/ip4/127.0.0.1/tcp/${r.addresses[0]!.split(":")[1]}/alg-relay/${r.peer}`;
	const b = await node(t, 41, { relay: { use: [relayAddr] } }, ["node.relay.reserve", "node.relay.accept", "echo"], onB);
	const a = await node(t, 42, aJson, ["node.relay.connect", "echo"], onA);
	// until B's reservation holds
	for (let i = 0; i < 100; i++) if (await nodeConnect(a, b.peerId, { addrs: [parseMultiaddr(relayAddr)] }).catch(() => sleep(50).then(() => undefined))) break;
	return { a, b };
}

test("the waiting times of hole punching: 30 min, 1 h, 2 h … 24 h; a network change ends them (VM7)", () => {
	assert.deepEqual(
		[1, 2, 3, 4, 5, 6, 7, 8, 20].map(punchWaitDelay),
		[30 * MIN, H, 2 * H, 4 * H, 8 * H, 16 * H, 24 * H, 24 * H, 24 * H],
	);
	// with an injected clock: blocked until the waiting time is over
	const waits = new Map<string, PunchWait>();
	let now = 1_000_000;
	const seen: number[] = [];
	for (let i = 0; i < 8; i++) {
		assert.ok(punchAllowed(waits, "b", now));
		const d = punchFailed(waits, "b", now);
		seen.push(d);
		assert.ok(!punchAllowed(waits, "b", now + d - 1), "not before the end");
		now += d;
	}
	assert.deepEqual(seen, [30 * MIN, H, 2 * H, 4 * H, 8 * H, 16 * H, 24 * H, 24 * H]);
	// a network change (VM14): a new attempt at once and again 30 min
	punchFailed(waits, "b", now);
	assert.ok(!punchAllowed(waits, "b", now));
	punchNetChanged(waits);
	assert.ok(punchAllowed(waits, "b", now));
	assert.equal(punchFailed(waits, "b", now), 30 * MIN);
	// in the first 6 min after a network change a failure waits 3 min and does not count (NW3), then 30 min
	punchNetChanged(waits);
	const changed = now;
	now += 10_000;
	for (let i = 0; i < 2; i++) {
		assert.equal(punchFailed(waits, "b", now, changed), 3 * MIN);
		assert.equal(waits.get("b")!.failures, 0);
		now += 3 * MIN;
		assert.ok(punchAllowed(waits, "b", now));
	}
	assert.equal(punchFailed(waits, "b", now, changed), 30 * MIN);
	now += 30 * MIN;
	assert.equal(punchFailed(waits, "b", now, now), H, "a failure that counts already stays");
	// once it has worked: 30 min again
	punchFailed(waits, "b", now);
	punchSucceeded(waits, "b");
	assert.equal(punchFailed(waits, "b", now), 30 * MIN);
});

test("over a relay the manager ends direct after hole punching, without the application; only the initiator starts it (VM7)", async (t) => {
	const sa: PeerState[] = [];
	const sb: PeerState[] = [];
	const { a, b } = await viaRelay(t, {}, (_p, s) => sa.push(s), (_p, s) => void (s === "punching" && sb.push(s)));
	await until("direct by itself", () => live(a, b.peerId).length === 1 && !relayedConn(live(a, b.peerId)[0]!));
	await until("the relayed one is gone", () => nodeConns(a, b.peerId).every((c) => !relayedConn(c) || c.closed));
	assert.equal(sa.filter((s) => s === "punching").length, 1, "A punched once");
	assert.ok(sa.indexOf("relayed") < sa.indexOf("punching") && sa.lastIndexOf("direct") > sa.indexOf("punching"), sa.join(" "));
	assert.equal(sb.length, 0, "B, the responder over the relay, does not start");
});

test("with \"connect\": {\"punch\": false} the connection stays relayed (VM7)", async (t) => {
	const sa: PeerState[] = [];
	const { a, b } = await viaRelay(t, { connect: { punch: false } }, (_p, s) => sa.push(s), () => {});
	await sleep(1500);
	const c = live(a, b.peerId);
	assert.equal(c.length, 1);
	assert.ok(relayedConn(c[0]!), "still relayed");
	assert.ok(!sa.includes("punching"));
});
