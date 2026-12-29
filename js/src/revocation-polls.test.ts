/**
 * Whom a node asks for revocations, how often, and what an answer is worth (SPEC 8.8, PLANUNG RE9, RE12). The
 * same cases in go/revocation_polls_test.go and rust/tests/revocation_polls.rs.
 */
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, tokenRefsOf } from "./access.ts";
import { createAuthorizer, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { monotonicNow } from "./clock.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { METHOD } from "./manifest.ts";
import { createRevocationStore, pollDue, REVOCATION_PEERS, revocationsGapless, revokedIds, type RevocationStore } from "./revocations.ts";
import { createRoot, issueToken, signRevocation } from "./roots.ts";
import { closeRpc, createService, type RpcConn } from "./rpc.ts";
import { bundleValue } from "./token.ts";
import { connectHello, recv, send } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const id = (b: number) => createIdentity(seed(b), "classic").peerId;
const server = id(2);
const root = createRoot(seed(7), "classic");
const service = createService([{ name: "echo", id: 8, handler: () => null }]);
const until = Math.floor(Date.now() / 1000) + 86_400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eventually = async (what: string, f: () => boolean) => {
	for (const t0 = Date.now(); !f(); await sleep(10)) assert.ok(Date.now() - t0 < 5000, what);
};
/** The list of the root: seq 1 to 9. */
const list = Array.from({ length: 9 }, (_, i) => signRevocation(root, i + 1, new Uint8Array(64).fill(i + 1), until));

/** What a side made by hand sends for `$revocations(root, since)`. */
type Answer = (id: number, since: number) => Frame[];
const items = (id: number, seqs: number[]): Frame[] => seqs.map((q) => ({ type: "item", id, value: list[q - 1]! }));
const empty: Answer = (id) => [{ type: "done", id, result: 0 }];
const honest: Answer = (id, since) => [...items(id, [1, 2, 3].filter((q) => q > since)), { type: "done", id, result: 3 }];

/** A node that asks for the revocations of the root, and sides with a token that answer as given. */
async function node(t: T, o: { pollMs?: number; perPoll?: number } = {}): Promise<{ store: RevocationStore; join: (peer: number, answer: Answer) => Promise<{ asked: number[]; end: () => void }> }> {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
	const store = createRevocationStore([{ rootId: root.rootId }], { pollMs: o.pollMs ?? 3_600_000, perPoll: o.perPoll, answerMs: 2000 });
	const conns: RpcConn[] = [];
	const n = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, rpc: { access: createAccess(az, { admissionMs: 2000 }), revocations: store }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => n.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		n.close();
	});
	const port = (n.address() as AddressInfo).port;
	const join = async (peer: number, answer: Answer) => {
		const tok = (await issueToken(root, { holder: id(peer), rights: ["echo"], expires: new Date(until * 1000) })) as TokenBundle;
		const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(peer), remote: server }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf([tok]) });
		const side = { asked: [] as number[], end: () => sc.socket.destroy() };
		t.after(side.end);
		void (async () => {
			for (;;) {
				for (const f of decodeFrames(await recv(sc))) {
					if (f.type !== "call") continue;
					if (f.method === METHOD.token) send(sc, encodeFrames([{ type: "done", id: f.id, result: bundleValue(tok) }]));
					else if (f.method !== METHOD.revocations) send(sc, encodeFrames([{ type: "error", id: f.id, code: 404 }]));
					else {
						const since = Number((f.args as unknown[])[1]);
						side.asked.push(since);
						send(sc, encodeFrames(answer(f.id, since)));
					}
				}
			}
		})().catch(() => {});
		send(sc, encodeFrames([{ type: "call", id: 1, method: 8, args: [] }])); // the node waits for the first message
		return side;
	};
	return { store, join };
}

for (const [what, answer] of [["empty", empty], ["404", (id) => [{ type: "error", id, code: 404 }]], ["null", (id) => [{ type: "done", id, result: null }]]] as Array<[string, Answer]>)
	test(`the answer of one peer does not stand for all: ${what} (RE9)`, async (t) => {
		const { store, join } = await node(t);
		const first = await join(1, answer);
		await eventually("the first one is asked", () => first.asked.length === 1);
		// a new connection of the same peer changes nothing
		first.end();
		const again = await join(1, answer);
		await join(3, honest);
		await eventually("the list comes from the second one", () => revokedIds(store).length === 3);
		assert.deepEqual(again.asked, []);
	});

test("after three answers nobody else is asked (RE9)", async (t) => {
	const { store, join } = await node(t);
	const sides = [];
	for (let peer = 10; peer < 15; peer++) {
		const s = await join(peer, honest);
		sides.push(s);
		if (sides.length <= REVOCATION_PEERS) await eventually(`${peer} is asked`, () => s.asked.length === 1);
	}
	await sleep(100);
	assert.deepEqual(sides.map((s) => s.asked), [[0], [3], [3], [], []]);
	// after the interval again
	const r = store.roots.get(toHex(root.rootId))!;
	const now = monotonicNow();
	assert.equal(pollDue(store, r, "ff", now), false);
	assert.equal(pollDue(store, r, "ff", now + store.pollMs), true);
	assert.equal(r.asked.size, 3);
	assert.equal(pollDue(store, r, "ff", now + 2 * store.pollMs), true);
	assert.equal(r.asked.size, 0, "nobody stays for ever");
});

test("a list with a gap that is longer than one poll takes comes in parts (RE12)", async (t) => {
	const { store, join } = await node(t, { perPoll: 3, pollMs: 400 });
	// seq 1 and 2 have expired long ago, nobody has them any more
	const s = await join(1, (id, since) => [...items(id, [3, 4, 5, 6, 7, 8, 9].filter((q) => q > since)), { type: "done", id, result: 9 }]);
	await eventually("all of them", () => revokedIds(store).length === 7);
	assert.deepEqual(s.asked.slice(0, 3), [0, 5, 8]);
	assert.equal(revocationsGapless(store, root.rootId), 0);
	// the next one begins at the gap again: it may be filled meanwhile
	await eventually("asked again", () => s.asked.length > 3);
	assert.equal(s.asked[3], 0);
});

test("entries that are not in order end the poll (RE12)", async (t) => {
	const { store, join } = await node(t);
	const s = await join(1, (id) => [...items(id, [1, 2, 2, 3]), { type: "done", id, result: 3 }]);
	await eventually("up to there", () => revokedIds(store).length === 2);
	await sleep(50);
	assert.equal(revokedIds(store).length, 2);
	assert.deepEqual(s.asked, [0]);
	const r = store.roots.get(toHex(root.rootId))!;
	assert.deepEqual([...r.asked.values()].map((a) => a.counts), [false]);
});
