import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo, type Server } from "node:net";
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
import { KIND } from "./manifest.ts";
import { runNode } from "./run.ts";
import { closeRpc, closeRpcGracefully, CODE, createService, invokeName, isCallError, notifyName, openStreamName, serveRpc, streamRecv, type RpcConn } from "./rpc.ts";
import { socketPathMax } from "./socket-path.ts";
import { connectHello, type Address } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const own = createRoot(seed(2), "classic"); // the node's own key (8.1)
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number) => createIdentity(seed(s), "classic").peerId;

async function token(holder: number, g: Omit<Grant, "holder" | "expires">, r = root): Promise<TokenBundle> {
	return await issueToken(r, { holder: peerOf(holder), ...g, expires: EXP });
}

/** Fresh node: no roots, no adminRemote. */
function nodeDir(t: T): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-local-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", limits: { datalogTimeMs: 1000 } }, null, "\t"));
	return dir;
}

/** Own address per test, so that parallel tests do not interfere. */
function testPath(dir: string): string {
	return process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}test-${randomBytes(8).toString("hex")}` : join(dir, "node.sock");
}

async function start(t: T, dir: string) {
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const notes: Value[] = [];
	const service = createService([
		{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
		{ name: "note", id: 9, kind: KIND.notify, handler: (c) => (notes.push(c.args[0]!), null) },
		...adminMethods(admin),
		...adminWriteMethods(n),
	]);
	const conns: RpcConn[] = [];
	const cfg = {
		accept: { handshake: n.handshake, failureDelayMs: 0 },
		rpc: n.rpc,
		limits: n.limits,
		onConn: (c: RpcConn) => {
			conns.push(c);
			trackConn(admin, c, "in");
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
	return { port: (tcp.address() as AddressInfo).port, path, peerId: n.identity.peerId, service, cfg, notes };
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

test("fresh node: first root list only locally, over the network 403", async (t) => {
	const s = await start(t, nodeDir(t));
	// Over the network: token of the own root (the only one a fresh node knows)
	const net = await dial(t, s, { host: "127.0.0.1", port: s.port }, 1, [await token(1, { rights: ["admin.roots.add", "admin.roots.ls", "admin.config.set"] }, own)]);
	assert.equal(await code(net, "admin.roots.add", [root.rootId]), CODE.forbidden);
	assert.equal(await code(net, "admin.config.set", [{ mode: "open" }]), CODE.forbidden);
	// Locally without token, with any key
	const local = await dial(t, s, { path: s.path }, 5);
	assert.deepEqual(await invokeName(local, "admin.roots.ls"), []);
	assert.equal(await invokeName(local, "admin.roots.add", [root.rootId]), null);
	assert.equal(await invokeName(local, "admin.config.set", [{ limits: { admissionS: 2 } }]), null);
	assert.deepEqual((await invokeName(local, "admin.roots.ls")) as Uint8Array[], [root.rootId].map((r) => new Uint8Array(r)));
	assert.equal(await invokeName(local, "echo", ["local"]), "local", "application methods too, without token");
	// The new root applies immediately over the network
	const user = await dial(t, s, { host: "127.0.0.1", port: s.port }, 3, [await token(3, { rights: ["echo"] })]);
	assert.equal(await invokeName(user, "echo", ["net"]), "net");
	// admin.peers shows the local connection without address
	const st = await openStreamName(local, "admin.peers", [false]);
	const addresses: string[] = [];
	for (;;) {
		const r = await streamRecv(st);
		if (r.done) break;
		addresses.push((r.value as { address: string }).address);
	}
	assert.ok(addresses.includes("local"), addresses.join(","));
});

test("local: wrong node fails the handshake, address can be taken only once", async (t) => {
	const s = await start(t, nodeDir(t));
	await assert.rejects(dial(t, s, { path: s.path }, 5, [], peerOf(3)), "client expects a different node");
	await assert.rejects(serveLocal(s.service, s.cfg, s.path), "second node on the same address");
	assert.equal(await invokeName(await dial(t, s, { path: s.path }, 5), "echo", [1]), 1, "the first one keeps listening");
});

test("local: no per-IP limits (20 connections at once, above handshakeRate and connectionsPerIp)", async (t) => {
	const s = await start(t, nodeDir(t));
	const conns = await Promise.all(Array.from({ length: 20 }, (_, i) => dial(t, s, { path: s.path }, 10 + i)));
	const echoes = await Promise.all(conns.map((c, i) => invokeName(c, "echo", [i])));
	assert.deepEqual(echoes, Array.from({ length: 20 }, (_, i) => i));
});

test("local: graceful close sends a queued NOTIFY and does not wait for the deadline (SPEC 6.6)", async (t) => {
	const s = await start(t, nodeDir(t));
	for (let i = 0; i < 3; i++) {
		const c = await dial(t, s, { path: s.path }, 10 + i);
		await notifyName(c, "note", [i]);
		const t0 = Date.now();
		await closeRpcGracefully(c, 5000);
		assert.ok(Date.now() - t0 < 1000, `closing took ${Date.now() - t0} ms`);
		const end = Date.now() + 3000;
		while (s.notes.length < i + 1 && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
		assert.equal(s.notes[i], i);
	}
});

test("only a socket nobody listens on is removed, never a file (PLANUNG RA13)", { skip: process.platform === "win32" }, async (t) => {
	const s = await start(t, nodeDir(t));
	const dir = mkdtempSync(join(tmpdir(), "alg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "notes.txt");
	writeFileSync(file, "mine");
	await assert.rejects(serveLocal(s.service, s.cfg, file), /not a socket/);
	assert.equal(readFileSync(file, "utf8"), "mine");
	// a socket left by a node that was killed: bound, then moved, so that closing does not remove it
	const left = join(dir, "node.sock");
	const old = createServer();
	await new Promise<void>((r) => old.listen(left, r));
	linkSync(left, `${left}.kept`);
	await new Promise<void>((r) => old.close(() => r()));
	const before = process.umask();
	const again = await serveLocal(s.service, s.cfg, `${left}.kept`);
	t.after(() => again.close());
	assert.equal(statSync(`${left}.kept`).mode & 0o777, 0o600);
	assert.equal(process.umask(), before, "the umask is as before");
});

test("default address of the local transport", () => {
	const id = peerOf(2);
	const p = localPath(id, join("x", "y"));
	if (process.platform === "win32") assert.equal(p, `\\\\.\\pipe\\alligator-${peerIdText(id)}`);
	else assert.equal(p, join("x", "y", "node.sock"));
});

test("a path that does not fit into a Unix socket address says so (PLANUNG CI16)", async (t) => {
	assert.deepEqual(["win32", "linux", "darwin"].map(socketPathMax), [0, 107, 103]);
	if (process.platform === "win32") return;
	const dir = mkdtempSync(join(tmpdir(), "alg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const long = join(dir, "n".repeat(110));
	mkdirSync(long);
	writeFileSync(join(long, "node.seed"), "07".repeat(32) + "\n", { mode: 0o600 });
	writeFileSync(join(long, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false }));
	await assert.rejects(runNode(join(long, "node.json")), /the path is too long \(\d+ characters, at most \d+ here\)\. Set "local"/);
});

test("a path that is too long says so to a caller, and costs a running node no socket (PLANUNG CI24)", { skip: process.platform === "win32" }, async (t) => {
	const s = await start(t, nodeDir(t));
	const dir = mkdtempSync(join(tmpdir(), "alg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const long = join(dir, "n".repeat(110));
	mkdirSync(long);
	symlinkSync(long, join(dir, "s"));
	const short = join(dir, "s", "node.sock");
	const running = await serveLocal(s.service, s.cfg, short);
	t.after(() => running.close());
	await assert.rejects(serveLocal(s.service, s.cfg, join(long, "node.sock")), /the path is too long/);
	assert.equal(await invokeName(await dial(t, s, { path: short }, 5), "echo", ["still there"]), "still there");
	await assert.rejects(dial(t, s, { path: join(long, "node.sock") }, 5), { code: "address", message: /the path is too long/ });
});

test("key local in node.json (11.4)", () => {
	const id = peerOf(2);
	const dir = join("x", "y");
	assert.equal(configLocalPath(null, id, dir), localPath(id, dir));
	assert.equal(configLocalPath(false, id, dir), undefined);
	if (process.platform === "win32") {
		assert.equal(configLocalPath("\\\\.\\pipe\\my-node", id, dir), "\\\\.\\pipe\\my-node");
		assert.throws(() => configLocalPath("admin.sock", id, dir), /named pipe/);
	} else assert.equal(configLocalPath("admin.sock", id, dir), join(dir, "admin.sock"));
});
