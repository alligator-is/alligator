import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAccess, tokenRefsOf } from "./access.ts";
import { createAuthorizer, type TokenBundle } from "./authorizer.ts";
import { fromHex, toHex } from "./bytes.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import type { HandshakeConfig } from "./noise.ts";
import { addRevocation, addRevocationRoot, createRevocationStore, learnRootPqKeys, loadRootPqKeys, pruneRevocations, revocationsGapless, revocationsSince, revokedIds, type RevocationStore } from "./revocations.ts";
import { createRoot, inspectToken, issueToken, signRevocation, verifyRevocation } from "./roots.ts";
import { closeRpc, CODE, createService, invoke, invokeName, isCallError, items, openStream, pollRevocations, serveRpc, streamResult, type RpcConn } from "./rpc.ts";
import { connectHello, type AcceptOptions } from "./transport.ts";

type V = {
	roots: { classic: { rootId: string }; pq: { rootId: string; rootPqKey: string }; other: { rootId: string } };
	cases: Array<{ name: string; root: "classic" | "pq"; entry: string; rootPqKey: string | null; valid: boolean; seq?: number; revocationId?: string; until?: number }>;
	store: { root: string; now: string; entries: Record<string, string>; steps: Array<Record<string, unknown>> };
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/revocation.json", import.meta.url), "utf8")) as V;

test("vectors: verify entries (8.8)", () => {
	for (const c of v.cases) {
		const rootId = fromHex(v.roots[c.root].rootId);
		let got;
		try {
			got = verifyRevocation(fromHex(c.entry), rootId, c.rootPqKey ? fromHex(c.rootPqKey) : undefined);
		} catch {
			got = undefined;
		}
		assert.equal(!!got, c.valid, c.name);
		if (got) assert.deepEqual({ seq: got.seq, revocationId: toHex(got.revocationId), until: got.until }, { seq: c.seq, revocationId: c.revocationId, until: c.until }, c.name);
	}
});

function runStoreSteps(s: RevocationStore): void {
	const now = new Date(v.store.now);
	const seqs = (entries: Uint8Array[]) => entries.map((e) => verifyRevocation(e, fromHex(v.store.root)).seq);
	for (const st of v.store.steps) {
		if ("gapless" in st) assert.equal(revocationsGapless(s, fromHex(v.store.root)), st.gapless, "gapless");
		else if ("add" in st) assert.equal(addRevocation(s, fromHex(v.store.entries[st.add as string]!), now).result, st.expect, `add ${st.add}`);
		else if ("prune" in st) assert.equal(pruneRevocations(s, new Date(st.prune as string)), st.expect);
		else {
			const r = revocationsSince(s, fromHex((st.sinceRoot as string) ?? v.store.root), st.since as number);
			assert.deepEqual({ seqs: seqs(r.entries), maxSeq: r.maxSeq }, st.expect, `since ${st.since}`);
		}
	}
}

test("vectors: store per root", () => {
	runStoreSteps(createRevocationStore([{ rootId: fromHex(v.store.root) }]));
});

test("store on disk: loaded and verified again", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-rev-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const roots = [{ rootId: fromHex(v.store.root) }];
	const s = createRevocationStore(roots, { dir });
	runStoreSteps(s);
	assert.deepEqual(readdirSync(dir), [v.store.root]);
	const s2 = createRevocationStore(roots, { dir, now: new Date(v.store.now) });
	assert.deepEqual(revocationsSince(s2, fromHex(v.store.root), 0).maxSeq, 5);
	assert.equal(revokedIds(s2).length, 1); // after deletion only seq 2 remains (until 0)
});

// ---- over a connection ----

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const client = createIdentity(seed(1), "classic").peerId;
const server = createIdentity(seed(2), "classic").peerId;
const root = createRoot(seed(7), "classic");
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: server };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }]);

async function pair(t: T, pollMs: number): Promise<{ c: RpcConn; serverStore: RevocationStore; clientStore: RevocationStore; tok: TokenBundle }> {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
	const serverStore = createRevocationStore([{ rootId: root.rootId }], { pollMs });
	const clientStore = createRevocationStore([{ rootId: root.rootId }], { pollMs: 3_600_000 });
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: acceptOpts, rpc: { access: createAccess(az, { admissionMs: 600 }), revocations: serverStore }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	const tok = (await issueToken(root, { holder: client, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) })) as TokenBundle;
	const sc = await connectHello({ host: "127.0.0.1", port: (node.address() as AddressInfo).port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf([tok]) });
	const c = serveRpc(sc, service, { tokens: [tok], revocations: clientStore });
	t.after(() => closeRpc(c));
	return { c, serverStore, clientStore, tok };
}

test("pq: key from roots/<root-id>.pq, waiting entries without key (11.4)", (t) => {
	const c = v.cases.find((x) => x.root === "pq" && x.valid)!;
	const entry = fromHex(c.entry);
	const key = fromHex(c.rootPqKey!);
	const id = fromHex(v.roots.pq.rootId);
	const base = mkdtempSync(join(tmpdir(), "alligator-revpq-"));
	t.after(() => rmSync(base, { recursive: true, force: true }));
	const dir = join(base, "revocations");
	const keys = join(base, "roots");
	const s = createRevocationStore([{ rootId: id }], { dir });
	s.keysDir = keys;
	assert.equal(addRevocation(s, entry).result, "root");
	assert.deepEqual(learnRootPqKeys(s, () => key), []);
	assert.equal(addRevocation(s, entry).result, "ok");
	const got = loadRootPqKeys(keys, [id]);
	assert.deepEqual(got.get(toHex(id)), key, "key stored");
	assert.equal(revokedIds(createRevocationStore([{ rootId: id, rootPqKey: key }], { dir })).length, 1);
	// without key: entries wait, the file stays as it is; with the key they come out
	const file = join(dir, toHex(id));
	const before = readFileSync(file);
	const without = createRevocationStore([{ rootId: id }], { dir });
	pruneRevocations(without);
	assert.equal(addRevocation(without, entry).result, "root");
	assert.equal(revokedIds(without).length, 0);
	assert.deepEqual(readFileSync(file), before, "file changed");
	assert.equal(learnRootPqKeys(without, () => key).length, 1);
	assert.equal(revokedIds(without).length, 1);
	// admin.roots.add of the known root with its key: taken over at once (no restart)
	const again = createRevocationStore([{ rootId: id }], { dir });
	assert.deepEqual(addRevocationRoot(again, { rootId: id }), []);
	assert.equal(addRevocationRoot(again, { rootId: id, rootPqKey: key }).length, 1);
	assert.equal(revokedIds(again).length, 1);
	assert.equal(addRevocation(again, entry).result, "known");
	// broken key file: skipped
	writeFileSync(join(keys, `${toHex(id)}.pq`), key.subarray(0, 100));
	assert.equal(loadRootPqKeys(keys, [id]).size, 0);
});

test("revocation reaches the node within one poll interval", async (t) => {
	const { c, clientStore, tok } = await pair(t, 300);
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	const id = (await inspectToken(tok.token, root.rootId)).blocks[0]!.revocationId;
	// The root publishes; the entry is now at the client.
	assert.equal(addRevocation(clientStore, signRevocation(root, 1, id, Math.floor(Date.now() / 1000) + 86_400)).result, "ok");
	const t0 = Date.now();
	for (;;) {
		const r = await invokeName(c, "echo", ["b"]).then(() => "ok", (e) => (isCallError(e) ? e.callCode : -1));
		if (r === CODE.forbidden) break;
		assert.ok(Date.now() - t0 < 1500, "not rejected within the interval");
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.ok(Date.now() - t0 < 1500);
	// After the deadline (600 ms) the connection stays open: still 403, not closed (8.10).
	await new Promise((r) => setTimeout(r, 700));
	await assert.rejects(invokeName(c, "echo", ["c"]), (e) => isCallError(e) && e.callCode === CODE.forbidden);
});

test("$revocations: answer, unknown root, wrong arguments", async (t) => {
	const { c, serverStore, clientStore } = await pair(t, 3_600_000);
	assert.equal(addRevocation(serverStore, signRevocation(root, 7, new Uint8Array(64).fill(1), 0)).result, "ok");
	const read = async (args: Parameters<typeof openStream>[3]) => {
		const s = await openStream(c, METHOD.revocations, KIND.output, args);
		const got = [];
		for await (const x of items(s)) got.push(x);
		return { got, result: await streamResult(s) };
	};
	const r = await read([root.rootId, 0]);
	assert.equal(r.got.length, 1);
	assert.equal(r.result, 7);
	assert.deepEqual(await read([root.rootId, 7]), { got: [], result: 7 });
	assert.deepEqual(await read([createRoot(seed(9), "classic").rootId, 0]), { got: [], result: null });
	await assert.rejects(read([root.rootId]), (e) => isCallError(e, CODE.badRequest));
	await assert.rejects(read([root.rootId, -1]), (e) => isCallError(e, CODE.badRequest));
	await assert.rejects(read([root.rootId, -0]), (e) => isCallError(e, CODE.badRequest), "a float, no uint");
	// The client polls at startup; the server defers its poll until admission.
	// Afterwards (or by hand) it has the server's entry.
	await pollRevocations(c, true);
	assert.equal(revocationsSince(clientStore, root.rootId, 0).maxSeq, 7);
	// another connection is asking about the root right now, perhaps one that knows less: who needs the
	// revocations of this side asks all the same (PLANUNG IW1)
	assert.equal(addRevocation(serverStore, signRevocation(root, 8, new Uint8Array(64).fill(2), 0)).result, "ok");
	const state = clientStore.roots.get(toHex(root.rootId))!;
	state.polling = true;
	assert.equal(await pollRevocations(c, true), 0);
	assert.equal(await pollRevocations(c, true, root.rootId), 1);
	assert.equal(state.polling, true); // the other one is still running
	assert.equal(revocationsSince(clientStore, root.rootId, 0).maxSeq, 8);
	await assert.rejects(invoke(c, METHOD.revocations, [root.rootId, 0]), (e) => isCallError(e)); // kind 0 to kind 2
});

test("a side that does not know a root is asked again only after the interval, also over a new connection (8.8, RE9)", async (t) => {
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: acceptOpts, rpc: { revocations: createRevocationStore([{ rootId: root.rootId }], { pollMs: 3_600_000 }) }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	// looks every 400 ms whether a poll is due
	const store = createRevocationStore([{ rootId: createRoot(seed(9), "classic").rootId }], { pollMs: 1600 });
	const dial = async () => {
		const sc = await connectHello({ host: "127.0.0.1", port: (node.address() as AddressInfo).port }, clientCfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
		const c = serveRpc(sc, service, { revocations: store });
		t.after(() => closeRpc(c));
		return c;
	};
	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const c = await dial();
	await sleep(150);
	const sent = c.sentMessages;
	assert.ok(sent > 0, "asked at the start");
	const other = await dial();
	await sleep(950);
	assert.equal(c.sentMessages, sent, "not asked again within the interval");
	assert.equal(other.sentMessages, 0, "nor over the other connection: it is the same peer");
	// whichever of the two looks first
	for (const t0 = Date.now(); c.sentMessages + other.sentMessages === sent; await sleep(50)) assert.ok(Date.now() - t0 < 3000, "asked again after the interval");
});
