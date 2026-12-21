import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo, Server } from "node:net";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { adminMethods, adminWriteMethods, createAdmin, trackConn } from "./admin.ts";
import type { TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity, peerIdText } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { configLocalPath, LOCAL_PIPE_PREFIX, localPath, serveLocal } from "./local.ts";
import { nodeFromConfig } from "./node.ts";
import { createRoot, issueToken, type Grant } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, openStreamName, serveRpc, streamRecv, type RpcConn } from "./rpc.ts";
import { connectHello, type Address } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const own = createRoot(seed(2), "classic"); // der eigene Schlüssel des Knotens (8.1)
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number) => createIdentity(seed(s), "classic").peerId;

async function token(holder: number, g: Omit<Grant, "holder" | "expires">, r = root): Promise<TokenBundle> {
	return await issueToken(r, { holder: peerOf(holder), ...g, expires: EXP });
}

/** Frischer Knoten: keine Roots, kein adminRemote. */
function nodeDir(t: T): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-local-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", limits: { datalogTimeMs: 1000 } }, null, "\t"));
	return dir;
}

/** Eigene Adresse pro Test, damit parallele Tests sich nicht stören. */
function testPath(dir: string): string {
	return process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}test-${randomBytes(8).toString("hex")}` : join(dir, "node.sock");
}

async function start(t: T, dir: string) {
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }, ...adminMethods(admin), ...adminWriteMethods(n)]);
	const conns: RpcConn[] = [];
	const cfg = {
		accept: { handshake: n.handshake, failureDelayMs: 0 },
		rpc: n.rpc,
		limits: n.limits,
		onConn: (c: RpcConn) => {
			conns.push(c);
			trackConn(admin, c, "ein");
		},
	};
	const tcp = serveNode(service, cfg);
	await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
	const path = testPath(dir);
	const local = await serveLocal(service, cfg, path);
	const servers: Server[] = [tcp, local];
	t.after(() => {
		for (const c of conns) closeRpc(c);
		for (const s of servers) s.close();
	});
	return { port: (tcp.address() as AddressInfo).port, path, peerId: n.identity.peerId, service, cfg };
}

async function dial(t: T, s: Awaited<ReturnType<typeof start>>, address: Address, clientSeed: number, tokens: TokenBundle[] = [], remote = s.peerId): Promise<RpcConn> {
	const sc = await connectHello(address, { profile: "classic", appKey: "test", seed: seed(clientSeed), remote }, { features: 0n, manifestHash: s.service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, s.service, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

async function code(c: RpcConn, m: string, args: Value[]): Promise<number> {
	return invokeName(c, m, args).then(
		() => 0,
		(e) => (isCallError(e) ? e.callCode : -1),
	);
}

test("frischer Knoten: erste Root-Liste nur lokal, über das Netz 403", async (t) => {
	const s = await start(t, nodeDir(t));
	// Über das Netz: Token des eigenen Roots (der einzige, den ein frischer Knoten kennt)
	const net = await dial(t, s, { host: "127.0.0.1", port: s.port }, 1, [await token(1, { rights: ["admin.roots.add", "admin.roots.ls", "admin.config.set"] }, own)]);
	assert.equal(await code(net, "admin.roots.add", [root.rootId]), CODE.forbidden);
	assert.equal(await code(net, "admin.config.set", [{ mode: "open" }]), CODE.forbidden);
	// Lokal ohne Token, mit beliebigem Schlüssel
	const local = await dial(t, s, { path: s.path }, 5);
	assert.deepEqual(await invokeName(local, "admin.roots.ls"), []);
	assert.equal(await invokeName(local, "admin.roots.add", [root.rootId]), null);
	assert.equal(await invokeName(local, "admin.config.set", [{ limits: { admissionS: 2 } }]), null);
	assert.deepEqual((await invokeName(local, "admin.roots.ls")) as Uint8Array[], [root.rootId].map((r) => new Uint8Array(r)));
	assert.equal(await invokeName(local, "echo", ["lokal"]), "lokal", "auch Anwendungsmethoden ohne Token");
	// Der neue Root gilt sofort über das Netz
	const user = await dial(t, s, { host: "127.0.0.1", port: s.port }, 3, [await token(3, { rights: ["echo"] })]);
	assert.equal(await invokeName(user, "echo", ["netz"]), "netz");
	// admin.peers zeigt die lokale Verbindung ohne Adresse
	const st = await openStreamName(local, "admin.peers", [false]);
	const addresses: string[] = [];
	for (;;) {
		const r = await streamRecv(st);
		if (r.done) break;
		addresses.push((r.value as { adresse: string }).adresse);
	}
	assert.ok(addresses.includes("lokal"), addresses.join(","));
});

test("lokal: falscher Knoten scheitert am Handshake, Adresse nur einmal belegbar", async (t) => {
	const s = await start(t, nodeDir(t));
	await assert.rejects(dial(t, s, { path: s.path }, 5, [], peerOf(3)), "Client erwartet einen anderen Knoten");
	await assert.rejects(serveLocal(s.service, s.cfg, s.path), "zweiter Knoten auf derselben Adresse");
	assert.equal(await invokeName(await dial(t, s, { path: s.path }, 5), "echo", [1]), 1, "der erste lauscht weiter");
});

test("lokal: keine Grenzen pro IP (20 Verbindungen auf einmal, über handshakeRate und connectionsPerIp)", async (t) => {
	const s = await start(t, nodeDir(t));
	const conns = await Promise.all(Array.from({ length: 20 }, (_, i) => dial(t, s, { path: s.path }, 10 + i)));
	const echoes = await Promise.all(conns.map((c, i) => invokeName(c, "echo", [i])));
	assert.deepEqual(echoes, Array.from({ length: 20 }, (_, i) => i));
});

test("Standardadresse des lokalen Transports", () => {
	const id = peerOf(2);
	const p = localPath(id, join("x", "y"));
	if (process.platform === "win32") assert.equal(p, `\\\\.\\pipe\\alligator-wire-${peerIdText(id)}`);
	else assert.equal(p, join("x", "y", "node.sock"));
});

test("Schlüssel local in node.json (11.4)", () => {
	const id = peerOf(2);
	const dir = join("x", "y");
	assert.equal(configLocalPath(null, id, dir), localPath(id, dir));
	assert.equal(configLocalPath(false, id, dir), undefined);
	if (process.platform === "win32") {
		assert.equal(configLocalPath("\\\\.\\pipe\\mein-knoten", id, dir), "\\\\.\\pipe\\mein-knoten");
		assert.throws(() => configLocalPath("admin.sock", id, dir), /Named Pipe/);
	} else assert.equal(configLocalPath("admin.sock", id, dir), join(dir, "admin.sock"));
});
