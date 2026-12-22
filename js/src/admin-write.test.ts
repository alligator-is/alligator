import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { adminMethods, adminWriteMethods, createAdmin, trackConn } from "./admin.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { nodeFromConfig } from "./node.ts";
import { createRoot, inspectToken, issueToken, rootIdText, signRevocation, tokenText, type Grant } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const root9 = createRoot(seed(9), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
const peerOf = (s: number) => createIdentity(seed(s), "classic").peerId;

async function token(holder: number, g: Omit<Grant, "holder" | "expires">, r = root): Promise<TokenBundle> {
	return await issueToken(r, { holder: peerOf(holder), ...g, expires: EXP });
}

/** Raise the evaluation time limit: under the load of the whole suite 5 ms is not always enough (finding). */
function nodeDir(t: T, json: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-adminw-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }, null, "\t"));
	return dir;
}

async function start(t: T, dir: string) {
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const service = createService([
		{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
		{ name: "kontakte.put", id: 9, handler: () => null },
		...adminMethods(admin),
		...adminWriteMethods(n),
	]);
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
	const stop = () => {
		for (const c of conns) closeRpc(c);
		server.close();
	};
	t.after(stop);
	return { port: (server.address() as AddressInfo).port, peerId: n.identity.peerId, service, n, stop };
}

async function dial(t: T, s: Awaited<ReturnType<typeof start>>, tokens: TokenBundle[], clientSeed: number): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port: s.port }, { profile: "classic", appKey: "test", seed: seed(clientSeed), remote: s.peerId }, { features: 0n, manifestHash: s.service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, s.service, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

/** Result code of a call: 0 = allowed. */
async function code(c: RpcConn, m: string, args: Value[]): Promise<number> {
	return invokeName(c, m, args).then(
		() => 0,
		(e) => codeOf(e) ?? -1,
	);
}

const PROTECTED = ["admin.roots.ls", "admin.roots.add", "admin.roots.remove", "admin.roots.info", "admin.roots.scope", "admin.config.set"];

test("takeover protection: without adminRemote, roots.* and config.set are closed over the network", async (t) => {
	const s = await start(t, nodeDir(t, {}));
	const exact = await dial(t, s, [await token(1, { rights: [...PROTECTED, "admin.groups.ls"] })], 1);
	for (const m of PROTECTED) assert.equal(await code(exact, m, []), CODE.forbidden, m);
	assert.equal(await code(exact, "admin.groups.ls", []), 0);
	const prefix = await dial(t, s, [await token(3, { prefixes: ["admin."] })], 3);
	for (const m of PROTECTED) assert.equal(await code(prefix, m, []), CODE.forbidden, m);
	for (const m of ["admin.groups.ls", "admin.tokens.ls", "admin.config.get"]) assert.equal(await code(prefix, m, []), 0, m);
});

test("takeover protection with adminRemote: only individual right(\"…\"), no prefix, no group", async (t) => {
	const dir = nodeDir(t, { adminRemote: true });
	writeFileSync(join(dir, "access.datalog"), 'group_prefix("admins", "admin.");\n');
	const json = JSON.parse(readFileSync(join(dir, "node.json"), "utf8"));
	writeFileSync(join(dir, "node.json"), JSON.stringify({ ...json, access: "access.datalog" }));
	const s = await start(t, dir);
	const exact = await dial(t, s, [await token(1, { rights: ["admin.roots.ls"] })], 1);
	assert.equal(await code(exact, "admin.roots.ls", []), 0);
	assert.equal(await code(exact, "admin.roots.add", [root9.rootId]), CODE.forbidden, "only the named method");
	const prefix = await dial(t, s, [await token(3, { prefixes: ["admin."] })], 3);
	assert.equal(await code(prefix, "admin.roots.ls", []), CODE.forbidden);
	const group = await dial(t, s, [await token(4, { groups: ["admins"] })], 4);
	assert.equal(await code(group, "admin.roots.ls", []), CODE.forbidden);
	assert.equal(await code(group, "admin.groups.ls", []), 0, "group suffices for the rest");
});

test("changes take effect immediately and persist after restart", async (t) => {
	const dir = nodeDir(t, { adminRemote: true });
	const s = await start(t, dir);
	const admin = await dial(t, s, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.add", "admin.roots.ls", "admin.roots.remove", "admin.config.set"] })], 1);

	// Group: a token with group("ops") gets kontakte.put immediately
	const member = await dial(t, s, [await token(3, { groups: ["ops"] })], 3);
	assert.equal(await code(member, "kontakte.put", []), CODE.forbidden);
	assert.equal(await invokeName(admin, "admin.groups.set", ["ops", ["echo"], ["kontakte."]]), null);
	assert.equal(await code(member, "kontakte.put", []), 0);
	assert.deepEqual(await invokeName(admin, "admin.groups.ls", []), [["ops", ["echo"], ["kontakte."]]]);
	assert.equal(await code(admin, "admin.groups.set", ["ops", [], []]), CODE.badRequest);
	assert.equal(await code(admin, "admin.groups.set", ["o\"ps", ["echo"], []]), CODE.badRequest);

	// Root 9: a token from it is valid after roots.add (before, the peer would not be admitted
	// at all in closed mode) and immediately no longer after roots.remove
	const nine = await token(4, { rights: ["echo"] }, root9);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId]), null);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId]), null, "twice is the same");
	assert.deepEqual(await invokeName(admin, "admin.roots.ls", []), [root.rootId, root9.rootId]);
	const c9b = await dial(t, s, [nine], 4);
	assert.equal(await code(c9b, "echo", ["y"]), 0);
	assert.equal(await invokeName(admin, "admin.roots.remove", [root9.rootId]), null);
	assert.equal(await code(c9b, "echo", ["z"]), CODE.forbidden);
	assert.equal(await code(admin, "admin.roots.remove", [root9.rootId]), CODE.notFound);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId]), null);

	// Own token: only with the node's peer ID as holder
	const own = await issueToken(root, { holder: s.peerId, rights: ["echo"], expires: EXP });
	assert.deepEqual(await invokeName(admin, "admin.tokens.put", [tokenText(own)]), tokenRef(own.token));
	assert.equal(await code(admin, "admin.tokens.put", [tokenText(await issueToken(root, { holder: peerOf(1), rights: ["echo"], expires: EXP }))]), CODE.badRequest);
	assert.equal(await code(admin, "admin.tokens.put", ["broken"]), CODE.badRequest);
	assert.deepEqual(await invokeName(admin, "admin.tokens.ls", []), [tokenRef(own.token)]);

	// Revocation: the token of peer 3 is gone immediately
	const victim = await token(5, { rights: ["echo"] });
	const cv = await dial(t, s, [victim], 5);
	assert.equal(await code(cv, "echo", ["a"]), 0);
	const id = (await inspectToken(victim.token, root.rootId)).blocks[0]!.revocationId;
	const entry = signRevocation(root, 1, id, 0);
	assert.equal(await invokeName(admin, "admin.revocations.put", [entry]), null);
	assert.equal(await invokeName(admin, "admin.revocations.put", [entry]), null, "known is not an error");
	assert.equal(await code(cv, "echo", ["b"]), CODE.forbidden);
	assert.equal(await code(admin, "admin.revocations.put", [new Uint8Array([1, 2, 3])]), CODE.badRequest);

	// Configuration: only allowed keys, check per 11.4
	assert.equal(await invokeName(admin, "admin.config.set", [{ limits: { admissionS: 2 }, mode: "closed" }]), null);
	assert.equal(await code(admin, "admin.config.set", [{ limits: { admissionS: 99 } }]), CODE.badRequest);
	assert.equal(await code(admin, "admin.config.set", [{ seed: "other.seed" }]), CODE.badRequest);
	const cfg = (await invokeName(admin, "admin.config.get", [])) as { [k: string]: Value };
	assert.equal((cfg.limits as { [k: string]: Value }).admissionS, 2);
	assert.equal((cfg.limits as { [k: string]: Value }).connections, 1024, "with default values");
	assert.deepEqual(cfg.roots, [rootIdText(root.rootId), rootIdText(root9.rootId)]);
	assert.equal(cfg.access, "access.datalog");
	assert.equal(cfg.adminRemote, true);

	// Restart: everything still there
	s.stop();
	const again = await start(t, dir);
	const a2 = await dial(t, again, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.ls"] })], 1);
	assert.deepEqual(await invokeName(a2, "admin.groups.ls", []), [["ops", ["echo"], ["kontakte."]]]);
	assert.deepEqual(await invokeName(a2, "admin.roots.ls", []), [root.rootId, root9.rootId]);
	assert.deepEqual(await invokeName(a2, "admin.tokens.ls", []), [tokenRef(own.token)]);
	assert.deepEqual(again.n.rpc.tokens!.map((b) => [...b.token]), [[...own.token]], "own tokens go into the call layer");
	assert.equal(((await invokeName(a2, "admin.config.get", [])) as { limits: { admissionS: number } }).limits.admissionS, 2);
	// Revocation retained: the token no longer admits the peer, after admissionS (2 s) the connection is closed
	assert.equal(await code(await dial(t, again, [victim], 5), "echo", ["c"]), CODE.connectionLost, "revocation persists");
	assert.equal(await code(await dial(t, again, [await token(3, { groups: ["ops"] })], 3), "kontakte.put", []), 0);
	assert.ok(existsSync(join(dir, "held")));
	assert.equal(await invokeName(a2, "admin.tokens.remove", [tokenRef(own.token)]), null);
	assert.deepEqual(await invokeName(a2, "admin.tokens.ls", []), []);
	assert.equal(await invokeName(a2, "admin.groups.remove", ["ops"]), null);
	assert.equal(readFileSync(join(dir, "access.datalog"), "utf8"), "");
});

test("scopes of roots (PLANUNG BR10): set, remove, 404, 400, add keeps an existing root, restart", async (t) => {
	const dir = nodeDir(t, { adminRemote: true });
	const s = await start(t, dir);
	const admin = await dial(t, s, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.add", "admin.roots.info", "admin.roots.scope", "admin.roots.ls", "admin.config.set"] })], 1);
	const id9 = rootIdText(root9.rootId);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId, null, { prefixes: ["echo"], groups: ["ops"] }]), null);
	const info = (await invokeName(admin, "admin.roots.info", [])) as Array<{ id: Uint8Array; scope?: Value }>;
	const want = [rootIdText(root.rootId), id9].sort().map((id) => (id === id9 ? { id, scope: { prefixes: ["echo"], groups: ["ops"] } } : { id }));
	assert.deepEqual(JSON.parse(JSON.stringify(info.map((x) => ({ ...x, id: rootIdText(x.id) })))), want);
	const nine = await dial(t, s, [await token(4, { rights: ["echo", "kontakte.put", "admin.status"] }, root9)], 4);
	assert.equal(await code(nine, "echo", ["x"]), 0);
	assert.equal(await code(nine, "kontakte.put", []), CODE.forbidden, "outside the scope");
	// a restricted root never reaches takeover methods, even with a prefix that covers them (BR6)
	assert.equal(await invokeName(admin, "admin.roots.scope", [root9.rootId, { prefixes: ["admin.", "echo"] }]), null);
	const boss = await dial(t, s, [await token(6, { rights: ["admin.roots.scope", "admin.status"] }, root9)], 6);
	assert.equal(await code(boss, "admin.status", []), 0);
	assert.equal(await code(boss, "admin.roots.scope", [root9.rootId, null]), CODE.forbidden);
	// unrestricted again
	assert.equal(await invokeName(admin, "admin.roots.scope", [root9.rootId, null]), null);
	assert.equal(await code(nine, "kontakte.put", []), 0);
	// add on an existing root changes nothing (no silent widening or narrowing)
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId, null, { prefixes: [] }]), null);
	assert.equal(await code(nine, "kontakte.put", []), 0);
	assert.equal(await code(admin, "admin.roots.scope", [createRoot(seed(11), "classic").rootId, null]), CODE.notFound);
	assert.equal(await code(admin, "admin.roots.scope", [root9.rootId, { prefixes: ["a b"] }]), CODE.badRequest);
	assert.equal(await code(admin, "admin.roots.scope", [root9.rootId, { prefixes: [], maxDays: 7 }]), CODE.badRequest);
	// written to node.json, effective after a restart
	assert.equal(await invokeName(admin, "admin.roots.scope", [root9.rootId, { groups: ["ops"] }]), null);
	const raw = JSON.parse(readFileSync(join(dir, "node.json"), "utf8")) as { roots: unknown[] };
	assert.deepEqual(raw.roots, [rootIdText(root.rootId), { id: id9, scope: { prefixes: [], groups: ["ops"] } }]);
	assert.deepEqual(JSON.parse(JSON.stringify(((await invokeName(admin, "admin.config.get", [])) as { roots: Value }).roots)), [rootIdText(root.rootId), { id: id9, scope: { prefixes: [], groups: ["ops"] } }]);
	s.stop();
	const again = await start(t, dir);
	assert.equal(await code(await dial(t, again, [await token(4, { rights: ["echo"] }, root9)], 4), "echo", ["y"]), CODE.forbidden, "no prefixes: no rights");
});
