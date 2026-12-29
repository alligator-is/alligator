/**
 * What a peer cannot do with a call, an answer or a wrong clock (SPEC 8.3, 8.8, 9.5, PLANUNG TK2, TK3,
 * TK5). The same cases in go/token_rules_test.go and rust/tests/token_rules.rs.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAccess, tokenRefsOf } from "./access.ts";
import { addToken, authorize, createAuthorizer, type TokenBundle } from "./authorizer.ts";
import { loadBiscuit, tokenPrecheck, tokenWeight } from "./biscuit.ts";
import { toHex } from "./bytes.ts";
import { decodeFrames, encodeFrames, type Frame } from "./frames.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { METHOD } from "./manifest.ts";
import { addRevocation, createRevocationStore, learnRootPqKeys, pruneRevocations, refetchAfterClock, revocationsGapless, revokedIds, type RevocationStore } from "./revocations.ts";
import { createRoot, inspectToken, issueToken, signRevocation } from "./roots.ts";
import { closeRpc, createService, serveRpc, type RpcConfig, type RpcConn } from "./rpc.ts";
import { bundleValue } from "./token.ts";
import { connectHello, recv, send, type SecureConn } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const id = (b: number) => createIdentity(seed(b), "classic").peerId;
const server = id(2);
const root = createRoot(seed(7), "classic");
const second = createRoot(seed(8), "classic");
const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }]);
const until = Math.floor(Date.now() / 1000) + 86_400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const eventually = async (what: string, f: () => boolean) => {
	for (const t0 = Date.now(); !f(); await sleep(20)) assert.ok(Date.now() - t0 < 5000, what);
};

async function serve(t: T, rpc: RpcConfig): Promise<number> {
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, rpc, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	return (node.address() as AddressInfo).port;
}

const dial = (port: number, peer: number, tokenRefs: Uint8Array[]) =>
	connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(peer), remote: server }, { features: 0n, manifestHash: service.manifestHash, tokenRefs });

/** A side made by hand: calls `echo`, gives its token and answers `$revocations` with `answer` (nothing: never). */
function byHand(t: T, sc: SecureConn, tok: TokenBundle, answer: (id: number, rootId: Uint8Array) => Frame[]): { asked: number; got: Frame[] } {
	const seen = { asked: 0, got: [] as Frame[] };
	t.after(() => sc.socket.destroy());
	void (async () => {
		for (;;) {
			for (const f of decodeFrames(await recv(sc))) {
				if (f.type !== "call") seen.got.push(f);
				else if (f.method === METHOD.token) send(sc, encodeFrames([{ type: "done", id: f.id, result: bundleValue(tok) }]));
				else if (f.method === METHOD.revocations) {
					seen.asked++;
					const frames = answer(f.id, (f.args as Uint8Array[])[0]!);
					if (frames.length) send(sc, encodeFrames(frames));
				} else send(sc, encodeFrames([{ type: "error", id: f.id, code: 404 }]));
			}
		}
	})().catch(() => {});
	send(sc, encodeFrames([{ type: "call", id: 1, method: 8, args: [new Uint8Array()] }])); // the node waits for the first message
	return seen;
}

const token = async (peer: number) => (await issueToken(root, { holder: id(peer), rights: ["echo"], expires: new Date(until * 1000) })) as TokenBundle;
const entryFor = async (tok: TokenBundle, seq: number) => signRevocation(root, seq, (await inspectToken(tok.token, root.rootId)).blocks[0]!.revocationId, until);

/** A node with a short time for an answer; the peer 1 holds a revoked token and answers as given. */
async function scenario(t: T, answer: (id: number, rootId: Uint8Array) => Frame[], pollMs: number, roots = [root]) {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: roots.map((r) => r.rootId) });
	const store = createRevocationStore(roots.map((r) => ({ rootId: r.rootId })), { pollMs, answerMs: 300 });
	const port = await serve(t, { access: createAccess(az, { admissionMs: 2000 }), revocations: store });
	const bad = await token(1);
	const seen = byHand(t, await dial(port, 1, tokenRefsOf([bad])), bad, answer);
	await eventually("the node asks the first side", () => seen.asked > 0);
	const honest = async (entries: Uint8Array[]): Promise<RevocationStore> => {
		const own = createRevocationStore([{ rootId: root.rootId }], { pollMs: 3_600_000 });
		for (const e of entries) assert.equal(addRevocation(own, e).result, "ok");
		const tok = await token(3);
		const c = serveRpc(await dial(port, 3, tokenRefsOf([tok])), service, { tokens: [tok], revocations: own });
		t.after(() => closeRpc(c));
		return own;
	};
	return { az, store, seen, bad, honest };
}

test("a side that never answers holds no other one up (TK3)", async (t) => {
	const { az, store, seen, bad, honest } = await scenario(t, () => [], 1000);
	await honest([await entryFor(bad, 1)]);
	await eventually("the node learns it from the second side", () => revokedIds(store).length === 1);
	assert.equal(addToken(az, id(1), bad), "revoked");
	assert.ok(seen.asked <= 2, `asked ${seen.asked} times: again only after the interval`);
	// it was told that nobody waits any more
	assert.ok(seen.got.some((f) => f.type === "error" && f.code === 499), "the call is canceled");
});

test("an invalid entry ends the poll, and it does not count as one (TK3)", async (t) => {
	const other = signRevocation(second, 1, new Uint8Array(64).fill(1), until);
	const { store, seen, bad, honest } = await scenario(t, (id) => [{ type: "item", id, value: other }, { type: "item", id, value: new Uint8Array(3) }, { type: "done", id, result: 9 }], 1200);
	await honest([await entryFor(bad, 1)]);
	const t0 = Date.now();
	await eventually("the node learns it from the second side", () => revokedIds(store).length === 1);
	assert.ok(Date.now() - t0 < 1000, "without waiting for the interval");
	assert.equal(seen.asked, 1);
});

test("new entries count before the next root is asked (TK3)", async (t) => {
	let bad: TokenBundle | undefined;
	let entry: Uint8Array | undefined;
	// The first root gets an answer, the second one never.
	const answer = (id: number, rootId: Uint8Array): Frame[] => (rootId[2] === root.rootId[2] && entry ? [{ type: "item", id, value: entry }, { type: "done", id, result: 1 }] : []);
	bad = await token(3);
	entry = await entryFor(bad, 1);
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId, second.rootId] });
	const store = createRevocationStore([{ rootId: root.rootId }, { rootId: second.rootId }], { pollMs: 3_600_000, answerMs: 60_000 });
	const port = await serve(t, { access: createAccess(az, { admissionMs: 2000 }), revocations: store });
	const own = await token(1);
	const seen = byHand(t, await dial(port, 1, tokenRefsOf([own])), own, answer);
	await eventually("both roots are asked for", () => seen.asked === 2);
	// Two polls may run side by side: the answer to the first can still be on its way.
	await eventually("the entry counts", () => addToken(az, id(3), bad) === "revoked");
});

test("a clock that was ahead: the entries come again (TK5)", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-clock-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const roots = [{ rootId: root.rootId }];
	const now = new Date();
	const ahead = new Date((until + 3600) * 1000);
	const entry = signRevocation(root, 1, new Uint8Array(64).fill(5), until);
	const s = createRevocationStore(roots, { dir });
	assert.equal(addRevocation(s, entry, now).result, "ok");
	refetchAfterClock(s, now);
	assert.equal(revocationsGapless(s, root.rootId), 1, "nothing was dropped");
	// ahead: the entry seems to be over, a new one as well
	pruneRevocations(s, ahead);
	assert.equal(addRevocation(s, signRevocation(root, 2, new Uint8Array(64).fill(6), until), ahead).result, "expired");
	assert.equal(revocationsGapless(s, root.rootId), 2);
	refetchAfterClock(s, new Date(ahead.getTime() - 200_000));
	assert.equal(revocationsGapless(s, root.rootId), 2, "a few minutes are no jump");
	// right again: after a restart and in the running node
	assert.equal(revocationsGapless(createRevocationStore(roots, { dir, now }), root.rootId), 0);
	assert.equal(revocationsGapless(createRevocationStore(roots, { dir, now: ahead }), root.rootId), 2);
	const r = s.roots.values().next().value!;
	r.asked.set("01", { again: Infinity, counts: true });
	refetchAfterClock(s, now);
	assert.deepEqual([revocationsGapless(s, root.rootId), r.asked.size, r.dropped], [0, 0, 0], "asked for again at once");
	assert.equal(addRevocation(s, entry, now).result, "ok");
	assert.equal(revocationsGapless(s, root.rootId), 1);
	assert.equal(revokedIds(s).length, 1);
	// what is really over does not come back
	const old = createRevocationStore(roots);
	assert.equal(addRevocation(old, signRevocation(root, 1, new Uint8Array(64).fill(5), 1000), now).result, "expired");
	refetchAfterClock(old, now);
	assert.equal(revocationsGapless(old, root.rootId), 1);
	// a pq root whose key is not here yet: what waits for it does not bring back the old `seq`
	const pq = createRoot(seed(7), "pq");
	const waits = createRevocationStore([{ rootId: pq.rootId }]);
	const w = waits.roots.values().next().value!;
	Object.assign(w, { pending: { entries: [], maxSeq: 4, gapless: 4 }, dropped: Math.floor(ahead.getTime() / 1000) });
	refetchAfterClock(waits, now);
	learnRootPqKeys(waits, () => pq.mldsa!.publicKey, now);
	assert.equal(revocationsGapless(waits, pq.rootId), 0);
});

/** Builds a token of `root` from Datalog. */
async function custom(code: string): Promise<Uint8Array> {
	const b = await loadBiscuit();
	const builder = b.Biscuit.builder();
	builder.addCode(code);
	return new Uint8Array(builder.build(b.PrivateKey.fromBytes(root.seed, b.SignatureAlgorithm.Ed25519)).toBytes());
}

test("a check cannot hold a node up (TK7)", async () => {
	const many = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join(", ");
	const vars = (n: number) => many(n, (i) => `$v${i}`);
	const weight = async (code: string) => tokenWeight(await custom(`${code};`));
	assert.equal(await weight(`right("echo")`), 1);
	assert.equal(await weight(`holder(1); check if peer($p), {${many(100, String)}}.contains($p)`), 4);
	assert.equal(await weight(`check if a(${vars(5)}), {${many(100, String)}}.contains($v0)`), 16);
	assert.equal(await weight(`check if a(${vars(39)}), b($v0)`), 7);
	assert.equal(await weight(`q(1) <- a(${vars(39)}), b($v0)`), 7);
	assert.equal(await weight(`a("${"x".repeat(1100)}")`), 3);
	const facts = Array.from({ length: 20 }, (_, i) => `a(${i});`).join("");
	const four = "a($a), a($b), a($c), a($d), $a > 99";
	for (const code of [`p(${many(200, () => "1")}); q(1) <- p(${vars(200)}), ${four}`, `s({${many(700, String)}}); check if s($s), ${four}`]) {
		const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
		assert.equal(addToken(az, id(1), { token: await custom(`holder(hex:${toHex(id(1))}); right("echo"); ${facts} ${code};`) }), "ok");
		const t0 = process.cpuUsage(); // not the clock: other tests run at the same time
		assert.deepEqual(authorize(az, { peer: id(1), method: "echo", kind: 0, args: [], now: new Date() }), { allow: false, cached: false, busy: true });
		assert.ok(process.cpuUsage(t0).user < 700_000, "without the weight 0.8 s to 14 s");
	}
	for (const e of [`"x".matches("y")`, "1 + 1 === 2", "{1}.union({2}).contains(1)", "{1}.intersection({1}).contains(1)"]) {
		const token = await custom(`right("echo"); check if ${e};`);
		assert.throws(() => tokenPrecheck(token), { code: "token-version" }, e);
	}
});

test("empty bytes as an argument of a call that waited: an answer, and the node goes on (TK2)", async (t) => {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
	const port = await serve(t, { access: createAccess(az, { admissionMs: 200 }) });
	const tok = await token(1);
	assert.equal(addToken(az, id(1), tok), "ok");
	// It names a token that it never gives, so the call waits and a timer continues it.
	const seen = byHand(t, await dial(port, 1, [new Uint8Array(16).fill(9)]), { token: new Uint8Array() }, () => []);
	await eventually("an answer", () => seen.got.some((f) => f.type === "done"));
	const own = byHand(t, await dial(port, 1, tokenRefsOf([tok])), tok, () => []);
	await eventually("the node goes on", () => own.got.some((f) => f.type === "done"));
});
