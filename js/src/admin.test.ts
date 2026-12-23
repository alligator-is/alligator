import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { adminMethods, createAdmin, trackConn } from "./admin.ts";
import { audit, auditEntryValue, createAuditLog, readAudit } from "./audit.ts";
import type { TokenBundle } from "./authorizer.ts";
import { encodeValue, type Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { nodeFromConfig } from "./node.ts";
import { createRoot, inspectToken, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, openStreamName, serveRpc, streamCancel, streamRecv, streamResult, type RpcConn, type Stream } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
const get = (v: Value, k: string) => (v as { [key: string]: Value })[k];

async function token(clientSeed: number, g: { rights?: string[]; prefixes?: string[] }): Promise<TokenBundle> {
	return { token: (await issueToken(root, { holder: createIdentity(seed(clientSeed), "classic").peerId, ...g, expires: EXP })).token };
}

/** Node (seed 2) from node.json with root 7 and the three admin methods. */
async function start(t: T) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-admin-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", roots: [rootIdText(root.rootId)] }));
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }, { name: "secret", id: 10, handler: () => "secret" }, ...adminMethods(admin)]);
	const conns: RpcConn[] = [];
	const server = serveNode(service, {
		accept: { handshake: n.handshake, failureDelayMs: 0 },
		rpc: n.rpc,
		limits: n.limits,
		onConn: (c) => {
			conns.push(c);
			trackConn(admin, c, "in");
		},
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	return { port: (server.address() as AddressInfo).port, peerId: n.identity.peerId, service, admin };
}

async function dial(t: T, s: Awaited<ReturnType<typeof start>>, tokens: TokenBundle[], clientSeed: number): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port: s.port }, { profile: "classic", appKey: "test", seed: seed(clientSeed), remote: s.peerId }, { features: 0n, manifestHash: s.service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, s.service, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

async function next(st: Stream): Promise<Value> {
	const r = await streamRecv(st, AbortSignal.timeout(3000));
	assert.ok(!r.done, "stream ended too early");
	return r.value;
}

test("admin.status, admin.peers and admin.log with right_prefix(\"admin.\")", async (t) => {
	const s = await start(t);
	const c = await dial(t, s, [await token(1, { prefixes: ["admin."] })], 1);
	const st = await invokeName(c, "admin.status", []);
	assert.deepEqual(Object.keys(st as object).sort(), ["addresses", "connections", "metadata-level", "peer-id", "profile", "reach", "uptime-s", "version"]);
	assert.equal(get(st, "version"), "alligator/2");
	assert.equal(get(st, "profile"), "classic");
	assert.deepEqual(get(st, "peer-id"), s.peerId);
	assert.equal(get(st, "connections"), 1);

	const peers = await openStreamName(c, "admin.peers", [false]);
	const p = await next(peers);
	assert.deepEqual(get(p, "peer-id"), createIdentity(seed(1), "classic").peerId);
	assert.match(get(p, "address") as string, /^127\.0\.0\.1:\d+$/);
	assert.equal(get(p, "direction"), "in");
	assert.equal(get(p, "open-calls"), 1, "admin.peers itself");
	assert.equal(await streamResult(peers), 1);

	await assert.rejects(invokeName(c, "secret", []), (e) => codeOf(e) === CODE.forbidden);
	const log = await openStreamName(c, "admin.log", [0, false]);
	const e = (await next(log)) as Value[];
	assert.equal(e[1], "forbidden");
	assert.equal(e[4], "secret");
	assert.equal(await streamResult(log), 1);

	await assert.rejects(invokeName(c, "admin.log", [0, false]), (e) => codeOf(e) === CODE.badRequest, "kind 2 not as kind 0");
	const bad = await openStreamName(c, "admin.log", [-1, false]);
	await assert.rejects(streamResult(bad), (e) => codeOf(e) === CODE.badRequest);
	const zero = await openStreamName(c, "admin.log", [-0, false]); // a float, no uint (SPEC 5.4)
	await assert.rejects(streamResult(zero), (e) => codeOf(e) === CODE.badRequest);
	// Without admin right: 403
	const other = await dial(t, s, [await token(3, { rights: ["echo"] })], 3);
	await assert.rejects(invokeName(other, "admin.status", []), (e) => codeOf(e) === CODE.forbidden);
});

test("admin.peers live: new connection and end", async (t) => {
	const s = await start(t);
	const c = await dial(t, s, [await token(1, { prefixes: ["admin."] })], 1);
	const peers = await openStreamName(c, "admin.peers", [true]);
	assert.equal(get(await next(peers), "end"), undefined);
	const other = await dial(t, s, [], 3);
	const added = await next(peers);
	assert.deepEqual(get(added, "peer-id"), createIdentity(seed(3), "classic").peerId);
	assert.equal(get(added, "end"), undefined);
	closeRpc(other);
	const ended = await next(peers);
	assert.deepEqual(get(ended, "peer-id"), get(added, "peer-id"));
	assert.equal(typeof get(ended, "end"), "number");
	streamCancel(peers);
	await assert.rejects(streamResult(peers));
	// The handler has finished: no watcher is left hanging
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(s.admin.watchers.size, 0);
});

test("admin.log live: new entries follow", async (t) => {
	const s = await start(t);
	const c = await dial(t, s, [await token(1, { prefixes: ["admin.", "echo"] })], 1);
	const log = await openStreamName(c, "admin.log", [Date.now(), true]);
	await assert.rejects(invokeName(c, "secret", ["x"]), (e) => codeOf(e) === CODE.forbidden);
	const e = (await next(log)) as Value[];
	assert.deepEqual([e[1], e[4]], ["forbidden", "secret"]);
	streamCancel(log);
	await assert.rejects(streamResult(log));
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(s.admin.audit!.listeners.size, 0);
});

test("readAudit reads files up to the first broken entry", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-audit-read-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const day = Date.UTC(2026, 11, 20, 12);
	const log = createAuditLog({ dir, now: () => day });
	audit(log, "token", { detail: "a" }, day);
	audit(log, "token", { detail: "b" }, day + 1);
	audit(log, "token", { detail: "c" }, day + 86_400_000);
	appendFileSync(join(dir, "2026-12-20"), encodeValue(auditEntryValue({ time: day + 2, kind: "token", peer: null, ip: null, detail: "d" })).subarray(0, 5));
	assert.deepEqual(readAudit(log, 0).map((e) => e.detail), ["a", "b", "c"]);
	assert.deepEqual(readAudit(log, day + 1).map((e) => e.detail), ["b", "c"]);
	assert.deepEqual(readAudit(log, day + 86_400_000).map((e) => e.detail), ["c"]);
	const mem = createAuditLog({ now: () => day });
	audit(mem, "token", { detail: "m" }, day);
	assert.deepEqual(readAudit(mem, 0).map((e) => e.detail), ["m"]);
});
