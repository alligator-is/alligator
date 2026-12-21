import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { nodeFromConfig } from "./node.ts";
import { addRevocation } from "./revocations.ts";
import { createRoot, inspectToken, issueToken, rootIdText, signRevocation } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, remoteManifest, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const client = createIdentity(seed(1), "classic").peerId;
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);

const service = createService([
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{ name: "kontakte.put", id: 9, handler: () => null },
	{ name: "geheim", id: 10, handler: () => "geheim" },
]);

/** Ordner mit Seed, node.json und access.datalog; der Knoten hat Seed 2. */
function nodeDir(t: T, json: Record<string, unknown>, access?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-node-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	if (access !== undefined) writeFileSync(join(dir, "access.datalog"), access);
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", ...(access !== undefined ? { access: "access.datalog" } : {}), ...json }));
	return dir;
}

async function start(t: T, dir: string): Promise<{ port: number; peerId: Uint8Array }> {
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const conns: RpcConn[] = [];
	const server = serveNode(service, { accept: { handshake: n.handshake, failureDelayMs: 0 }, rpc: n.rpc, limits: n.limits, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return { port: (server.address() as AddressInfo).port, peerId: n.identity.peerId };
}

async function dial(t: T, s: { port: number; peerId: Uint8Array }, tokens: TokenBundle[], clientSeed = 1): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port: s.port }, { profile: "classic", appKey: "test", seed: seed(clientSeed), remote: s.peerId }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, service, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

test("Knoten aus node.json: Roots, Gruppen, Speicher neben der Datei (3b.0)", async (t) => {
	const dir = nodeDir(t, { roots: [rootIdText(root.rootId)] }, 'group_prefix("admins", "kontakte.");\n');
	const s = await start(t, dir);
	const tok = (await issueToken(root, { holder: client, groups: ["admins"], rights: ["echo"], expires: EXP })) as TokenBundle;
	const c = await dial(t, s, [tok]);
	assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
	assert.equal(await invokeName(c, "kontakte.put", ["k"]), null);
	await assert.rejects(invokeName(c, "geheim"), (e) => codeOf(e) === CODE.forbidden);
	assert.deepEqual(readdirSync(join(dir, "tokens")), [toHex(tokenRef(tok.token))]);
	assert.ok(existsSync(join(dir, "audit", "keys")));
	assert.ok(readdirSync(join(dir, "audit")).some((f) => /^\d{4}-\d{2}-\d{2}$/.test(f)), "403 steht im Audit-Log");
});

test("Knoten aus node.json: eigener Root ohne Eintrag in roots, kurze Frist aus admissionS", async (t) => {
	const dir = nodeDir(t, { limits: { admissionS: 1 } });
	const s = await start(t, dir);
	const own = createRoot(seed(2), "classic");
	const tok = (await issueToken(own, { holder: client, rights: ["echo"], expires: EXP })) as TokenBundle;
	const c = await dial(t, s, [tok]);
	assert.equal(await invokeName(c, "echo", ["eigen"]), "eigen");
	// Anderer Peer ohne Token (Zulassung gilt pro Peer): kein Manifest, nach etwa 1 s zu.
	const other = await dial(t, s, [], 3);
	const t0 = Date.now();
	await assert.rejects(remoteManifest(other), (e) => codeOf(e) === CODE.connectionLost);
	assert.ok(Date.now() - t0 < 2000, `nach ${Date.now() - t0} ms geschlossen`);
});

test("Knoten aus node.json: gespeicherte Widerrufe gelten nach dem Neustart", async (t) => {
	const dir = nodeDir(t, { roots: [rootIdText(root.rootId)], limits: { admissionS: 1 } });
	const tok = (await issueToken(root, { holder: client, rights: ["echo"], expires: EXP })) as TokenBundle;
	const first = await start(t, dir);
	assert.equal(await invokeName(await dial(t, first, [tok]), "echo", ["vorher"]), "vorher");
	// Widerruf in den Speicher des Knotens legen, dann neu starten.
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const id = (await inspectToken(tok.token, root.rootId)).blocks[0]!.revocationId;
	assert.equal(addRevocation(n.rpc.revocations!, signRevocation(root, 1, id, 0)).result, "ok");
	const again = await start(t, dir);
	const c = await dial(t, again, [tok]);
	await assert.rejects(remoteManifest(c), (e) => codeOf(e) === CODE.connectionLost);
});
