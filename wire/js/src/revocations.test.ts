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
import { addRevocation, createRevocationStore, learnRootPqKeys, loadRootPqKeys, pruneRevocations, revocationsGapless, revocationsSince, revokedIds, type RevocationStore } from "./revocations.ts";
import { createRoot, inspectToken, issueToken, signRevocation, verifyRevocation } from "./roots.ts";
import { closeRpc, CODE, createService, invoke, invokeName, isCallError, items, openStream, pollRevocations, serveRpc, streamResult, type RpcConn } from "./rpc.ts";
import { connectHello, type AcceptOptions } from "./transport.ts";

type V = {
	roots: { classic: { rootId: string }; pq: { rootId: string; rootPqKey: string }; other: { rootId: string } };
	cases: Array<{ name: string; root: "classic" | "pq"; entry: string; rootPqKey: string | null; valid: boolean; seq?: number; revocationId?: string; bis?: number }>;
	store: { root: string; now: string; entries: Record<string, string>; steps: Array<Record<string, unknown>> };
};
const v = JSON.parse(readFileSync(new URL("../../vectors/revocation.json", import.meta.url), "utf8")) as V;

test("Vektoren: Einträge prüfen (8.8)", () => {
	for (const c of v.cases) {
		const rootId = fromHex(v.roots[c.root].rootId);
		let got;
		try {
			got = verifyRevocation(fromHex(c.entry), rootId, c.rootPqKey ? fromHex(c.rootPqKey) : undefined);
		} catch {
			got = undefined;
		}
		assert.equal(!!got, c.valid, c.name);
		if (got) assert.deepEqual({ seq: got.seq, revocationId: toHex(got.revocationId), bis: got.bis }, { seq: c.seq, revocationId: c.revocationId, bis: c.bis }, c.name);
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

test("Vektoren: Speicher pro Root", () => {
	runStoreSteps(createRevocationStore([{ rootId: fromHex(v.store.root) }]));
});

test("Speicher auf der Platte: geladen und wieder geprüft", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-rev-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const roots = [{ rootId: fromHex(v.store.root) }];
	const s = createRevocationStore(roots, { dir });
	runStoreSteps(s);
	assert.deepEqual(readdirSync(dir), [v.store.root]);
	const s2 = createRevocationStore(roots, { dir, now: new Date(v.store.now) });
	assert.deepEqual(revocationsSince(s2, fromHex(v.store.root), 0).maxSeq, 5);
	assert.equal(revokedIds(s2).length, 1); // nach dem Löschen nur noch seq 2 (bis 0)
});

// ---- über eine Verbindung ----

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

test("pq: Schlüssel aus roots/<root-id>.pq, wartende Einträge ohne Schlüssel (11.4)", (t) => {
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
	assert.deepEqual(got.get(toHex(id)), key, "Schlüssel gespeichert");
	assert.equal(revokedIds(createRevocationStore([{ rootId: id, rootPqKey: key }], { dir })).length, 1);
	// ohne Schlüssel: Einträge warten, die Datei bleibt, wie sie ist; mit dem Schlüssel kommen sie heraus
	const file = join(dir, toHex(id));
	const before = readFileSync(file);
	const without = createRevocationStore([{ rootId: id }], { dir });
	pruneRevocations(without);
	assert.equal(addRevocation(without, entry).result, "root");
	assert.equal(revokedIds(without).length, 0);
	assert.deepEqual(readFileSync(file), before, "Datei geändert");
	assert.equal(learnRootPqKeys(without, () => key).length, 1);
	assert.equal(revokedIds(without).length, 1);
	// kaputte Schlüsseldatei: übergangen
	writeFileSync(join(keys, `${toHex(id)}.pq`), key.subarray(0, 100));
	assert.equal(loadRootPqKeys(keys, [id]).size, 0);
});

test("Widerruf erreicht den Knoten innerhalb eines Abfrageintervalls", async (t) => {
	const { c, clientStore, tok } = await pair(t, 300);
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	const id = (await inspectToken(tok.token, root.rootId)).blocks[0]!.revocationId;
	// Der Root veröffentlicht; der Eintrag liegt jetzt beim Client.
	assert.equal(addRevocation(clientStore, signRevocation(root, 1, id, Math.floor(Date.now() / 1000) + 86_400)).result, "ok");
	const t0 = Date.now();
	for (;;) {
		const r = await invokeName(c, "echo", ["b"]).then(() => "ok", (e) => (isCallError(e) ? e.callCode : -1));
		if (r === CODE.forbidden) break;
		assert.ok(Date.now() - t0 < 1500, "nicht innerhalb des Intervalls abgelehnt");
		await new Promise((r) => setTimeout(r, 50));
	}
	assert.ok(Date.now() - t0 < 1500);
	// Nach der Frist (600 ms) bleibt die Verbindung offen: weiter 403, nicht getrennt (8.10).
	await new Promise((r) => setTimeout(r, 700));
	await assert.rejects(invokeName(c, "echo", ["c"]), (e) => isCallError(e) && e.callCode === CODE.forbidden);
});

test("$revocations: Antwort, unbekannter Root, falsche Argumente", async (t) => {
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
	// Der Client fragt beim Start ab; seine Abfrage stellt der Server bis zur Zulassung
	// zurück. Danach (oder von Hand) hat er den Eintrag des Servers.
	await pollRevocations(c, true);
	assert.equal(revocationsSince(clientStore, root.rootId, 0).maxSeq, 7);
	await assert.rejects(invoke(c, METHOD.revocations, [root.rootId, 0]), (e) => isCallError(e)); // kind 0 an kind 2
});
