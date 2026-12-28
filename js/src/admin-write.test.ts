import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { adminMethods, adminWriteMethods, createAdmin, trackConn } from "./admin.ts";
import { audit, readAudit } from "./audit.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import type { Value } from "./cbor.ts";
import { checkNodeConfig, loadNodeConfig } from "./config.ts";
import { INVITE_CONFIRM, INVITE_DEVICE, INVITE_MUTUAL, inviteCodeHash, inviteId, parseInvite } from "./invite.ts";
import { adminInviteMethods, INVITE_DIR, INVITE_ROOT_FILE, issueInviteToken } from "./invites.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { createIdentity, peerIdText } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { serveLocal } from "./local.ts";
import { nodeFromConfig } from "./node.ts";
import { createRoot, inspectToken, issueToken, rootIdText, signRevocation, tokenText, type Grant } from "./roots.ts";
import { type Call, closeRpc, CODE, createService, invokeName, isCallError, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const root9 = createRoot(seed(9), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
const peerOf = (s: number) => createIdentity(seed(s), "classic").peerId;

async function token(holder: number, g: Omit<Grant, "holder" | "expires">, r = root, expires = EXP): Promise<TokenBundle> {
	return await issueToken(r, { holder: peerOf(holder), ...g, expires });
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
		{ name: "contacts.put", id: 9, handler: () => null },
		...adminMethods(admin),
		...adminWriteMethods(n),
		...adminInviteMethods(n, admin),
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
	return { port: (server.address() as AddressInfo).port, peerId: n.identity.peerId, service, n, admin, stop };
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

test("the log settings change only at the node itself, also with adminRemote (PLANUNG LF3)", async (t) => {
	const dir = nodeDir(t, { adminRemote: true });
	const s = await start(t, dir);
	const file = () => JSON.parse(readFileSync(join(dir, "node.json"), "utf8")) as { log?: Value; metadata?: number };
	const admin = await dial(t, s, [await token(1, { prefixes: ["admin."], rights: ["admin.config.set"] })], 1);
	await assert.rejects(invokeName(admin, "admin.config.set", [{ metadata: 0, log: { keepDays: 1 } }]), (e) => isCallError(e) && e.callCode === CODE.forbidden && e.callMessage === '"log" can only be changed at the node itself');
	assert.equal(await code(admin, "admin.config.set", [{ log: { access: false } }]), CODE.forbidden);
	assert.deepEqual([file().log, file().metadata], [undefined, undefined], "nothing of it is taken over");
	assert.deepEqual(readAudit(s.n.rpc.audit!).map((e) => [e.kind, e.detail]), [["forbidden", "admin.config.set"], ["forbidden", "admin.config.set"]]);
	assert.equal(await code(admin, "admin.config.set", [{ metadata: 0 }]), 0);
	// over the local transport: the given keys change, the others stay
	const path = process.platform === "win32" ? `\\\\.\\pipe\\alligator-log-${process.pid}` : join(dir, "log.sock");
	const conns: RpcConn[] = [];
	const local = await serveLocal(s.service, { accept: { handshake: s.n.handshake, failureDelayMs: 0 }, rpc: s.n.rpc, onConn: (c) => conns.push(c) }, path);
	t.after(() => {
		for (const c of conns) closeRpc(c);
		local.close();
	});
	const sc = await connectHello({ path }, { profile: "classic", appKey: "test", seed: seed(5), remote: s.peerId }, { features: 0n, manifestHash: s.service.manifestHash, tokenRefs: [] });
	const here = serveRpc(sc, s.service, {});
	t.after(() => closeRpc(here));
	assert.equal(await invokeName(here, "admin.config.set", [{ log: { keepDays: 180 } }]), null);
	assert.equal(await invokeName(here, "admin.config.set", [{ log: { ipDays: 30 } }]), null);
	assert.equal(await invokeName(here, "admin.config.set", [{ log: { access: true } }]), null);
	assert.deepEqual(file().log, { keepDays: 180, ipDays: 30, access: true });
	assert.deepEqual({ ...((await invokeName(here, "admin.config.get")) as { log: { [k: string]: Value } }).log }, { keepDays: 180, ipDays: 30, access: true });
	await assert.rejects(invokeName(here, "admin.config.set", [{ log: { keepDays: 10 } }]), (e) => isCallError(e) && e.callCode === CODE.badRequest && !!e.callMessage?.startsWith("log.ipDays: "));
	const again = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	assert.deepEqual(again.rpc.audit!.periods, { keepMs: 180 * 86_400_000, ipMs: 30 * 86_400_000 });
	assert.equal(audit(again.rpc.audit!, "call", { detail: "echo" }), "ok", "after the restart");
});

test("changes take effect immediately and persist after restart", async (t) => {
	const dir = nodeDir(t, { adminRemote: true });
	const s = await start(t, dir);
	const admin = await dial(t, s, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.add", "admin.roots.ls", "admin.roots.remove", "admin.config.set"] })], 1);

	// Group: a token with group("ops") gets contacts.put immediately
	const member = await dial(t, s, [await token(3, { groups: ["ops"] })], 3);
	assert.equal(await code(member, "contacts.put", []), CODE.forbidden);
	assert.equal(await invokeName(admin, "admin.groups.set", ["ops", ["echo"], ["contacts."]]), null);
	assert.equal(await code(member, "contacts.put", []), 0);
	assert.deepEqual(await invokeName(admin, "admin.groups.ls", []), [["ops", ["echo"], ["contacts."]]]);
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
	for (const set of [{ seed: "other.seed" }, { peers: {} }, { metadata: -0 }] as { [k: string]: Value }[]) assert.equal(await code(admin, "admin.config.set", [set]), CODE.badRequest);
	const cfg = (await invokeName(admin, "admin.config.get", [])) as { [k: string]: Value };
	assert.equal((cfg.limits as { [k: string]: Value }).admissionS, 2);
	assert.equal((cfg.limits as { [k: string]: Value }).connections, 1024, "with default values");
	assert.deepEqual(cfg.roots, [rootIdText(root.rootId), rootIdText(root9.rootId)]);
	assert.equal(cfg.access, "access.datalog");
	assert.equal(cfg.adminRemote, true);
	// every key of 11.4 except v, seed, appKey and appKeyFile, also with its default (4f.9)
	const all = checkNodeConfig(JSON.parse(readFileSync(join(dir, "node.json"), "utf8"))).config!;
	assert.deepEqual(Object.keys(cfg).sort(), Object.keys(all).filter((k) => !["v", "seed", "appKey", "appKeyFile"].includes(k)).sort());
	assert.deepEqual([{ ...(cfg.nat as object) }, cfg.portMapping, { ...(cfg.relay as object) }], [{ observe: true, dialback: true, punch: true }, false, { serve: false, guests: false, use: [] }]);
	// invite like limits: the given keys change, the others stay (PLANUNG BA8)
	assert.equal(await invokeName(admin, "admin.config.set", [{ invite: { groups: ["friends"] } }]), null);
	assert.equal(await invokeName(admin, "admin.config.set", [{ invite: { confirm: true } }]), null);
	assert.equal(await code(admin, "admin.config.set", [{ invite: { groups: "friends" } }]), CODE.badRequest);
	const inv = ((await invokeName(admin, "admin.config.get", [])) as { [k: string]: Value }).invite as { [k: string]: Value };
	assert.deepEqual([inv.groups, inv.confirm], [["friends"], true]);

	// Restart: everything still there
	s.stop();
	const again = await start(t, dir);
	const a2 = await dial(t, again, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.ls"] })], 1);
	assert.deepEqual(await invokeName(a2, "admin.groups.ls", []), [["ops", ["echo"], ["contacts."]]]);
	assert.deepEqual(await invokeName(a2, "admin.roots.ls", []), [root.rootId, root9.rootId]);
	assert.deepEqual(await invokeName(a2, "admin.tokens.ls", []), [tokenRef(own.token)]);
	assert.deepEqual(again.n.rpc.tokens!.map((b) => [...b.token]), [[...own.token]], "own tokens go into the call layer");
	assert.equal(((await invokeName(a2, "admin.config.get", [])) as { limits: { admissionS: number } }).limits.admissionS, 2);
	// Revocation retained: the token no longer admits the peer, after admissionS (2 s) the connection is closed
	assert.equal(await code(await dial(t, again, [victim], 5), "echo", ["c"]), CODE.connectionLost, "revocation persists");
	assert.equal(await code(await dial(t, again, [await token(3, { groups: ["ops"] })], 3), "contacts.put", []), 0);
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
	const nine = await dial(t, s, [await token(4, { rights: ["echo", "contacts.put", "admin.status"] }, root9)], 4);
	assert.equal(await code(nine, "echo", ["x"]), 0);
	assert.equal(await code(nine, "contacts.put", []), CODE.forbidden, "outside the scope");
	// a restricted root never reaches takeover methods, even with a prefix that covers them (BR6)
	assert.equal(await invokeName(admin, "admin.roots.scope", [root9.rootId, { prefixes: ["admin.", "echo"] }]), null);
	const boss = await dial(t, s, [await token(6, { rights: ["admin.roots.scope", "admin.status"] }, root9)], 6);
	assert.equal(await code(boss, "admin.status", []), 0);
	assert.equal(await code(boss, "admin.roots.scope", [root9.rootId, null]), CODE.forbidden);
	// unrestricted again
	assert.equal(await invokeName(admin, "admin.roots.scope", [root9.rootId, null]), null);
	assert.equal(await code(nine, "contacts.put", []), 0);
	// add on an existing root changes nothing (no silent widening or narrowing)
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId, null, { prefixes: [] }]), null);
	assert.equal(await code(nine, "contacts.put", []), 0);
	assert.equal(await code(admin, "admin.roots.scope", [createRoot(seed(11), "classic").rootId, null]), CODE.notFound);
	assert.equal(await code(admin, "admin.roots.scope", [root9.rootId, { prefixes: ["a b"] }]), CODE.badRequest);
	assert.equal(await code(admin, "admin.roots.scope", [root9.rootId, { prefixes: [], admit: true }]), CODE.badRequest);
	assert.equal(await code(admin, "admin.roots.scope", [root9.rootId, { prefixes: [], maxDays: 366 }]), CODE.badRequest);
	// written to node.json, effective after a restart
	assert.equal(await invokeName(admin, "admin.roots.scope", [root9.rootId, { groups: ["ops"], maxDays: 7 }]), null);
	const raw = JSON.parse(readFileSync(join(dir, "node.json"), "utf8")) as { roots: unknown[] };
	assert.deepEqual(raw.roots, [rootIdText(root.rootId), { id: id9, scope: { prefixes: [], groups: ["ops"], maxDays: 7 } }]);
	assert.deepEqual(JSON.parse(JSON.stringify(((await invokeName(admin, "admin.config.get", [])) as { roots: Value }).roots)), [rootIdText(root.rootId), { id: id9, scope: { prefixes: [], groups: ["ops"], maxDays: 7 } }]);
	s.stop();
	const again = await start(t, dir);
	const week = await token(4, { rights: ["echo"] }, root9, new Date(Date.now() + 5 * 86_400_000));
	assert.equal(await code(await dial(t, again, [week], 4), "echo", ["y"]), CODE.forbidden, "no prefixes: no rights");
});

/** admin.roots.info with CBOR maps as plain objects and IDs in text form. */
const plainInfo = (v: Value): unknown[] => JSON.parse(JSON.stringify((v as Array<{ id: Uint8Array }>).map((x) => ({ ...x, id: rootIdText(x.id) }))));

test("roots with only group rights (PLANUNG ZB1): groups for every method except admin.*, no direct rights", async (t) => {
	const dir = nodeDir(t, { adminRemote: true });
	const s = await start(t, dir);
	const admin = await dial(t, s, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.add", "admin.roots.info", "admin.roots.scope", "admin.roots.remove"] })], 1);
	assert.equal(await invokeName(admin, "admin.groups.set", ["ops", ["echo"], ["contacts."]]), null);
	assert.equal(await invokeName(admin, "admin.groups.set", ["adm", [], ["admin."]]), null);
	assert.equal(await invokeName(admin, "admin.groups.set", ["other", ["echo"], []]), null);
	const id9 = rootIdText(root9.rootId);

	assert.equal(await code(admin, "admin.roots.add", [root9.rootId, null, { groups: ["ops", "ops"] }]), CODE.badRequest);
	assert.equal(await code(admin, "admin.roots.add", [root9.rootId, null, { groups: ["o ps"] }]), CODE.badRequest);
	assert.equal(await code(admin, "admin.roots.add", [root9.rootId, null, { groups: "ops" }]), CODE.badRequest);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId, null, { groups: ["ops", "adm"] }]), null);
	assert.equal(await invokeName(admin, "admin.roots.add", [root9.rootId]), null, "without a scope the scope stays");
	const scoped = (groups: string[]) => [rootIdText(root.rootId), id9].sort().map((id) => (id === id9 ? { id, scope: { prefixes: [], groups } } : { id }));
	assert.deepEqual(plainInfo(await invokeName(admin, "admin.roots.info", [])), scoped(["ops", "adm"]));

	// ops grants echo and contacts.*; adm maps to admin., which group rights never reach
	const member = await dial(t, s, [await token(4, { groups: ["ops", "adm", "other"], prefixes: [""], rights: ["echo"] }, root9)], 4);
	assert.equal(await code(member, "echo", ["x"]), 0);
	assert.equal(await code(member, "contacts.put", []), 0);
	assert.equal(await code(member, "admin.status", []), CODE.forbidden);
	assert.equal(await code(member, "admin.roots.info", []), CODE.forbidden);
	// right and right_prefix grant nothing without prefixes in the scope
	const direct = await dial(t, s, [await token(6, { prefixes: [""], rights: ["echo"] }, root9)], 6);
	assert.equal(await code(direct, "echo", ["y"]), CODE.forbidden);

	// A new scope replaces the old one at once: other alone is outside, so echo only via other
	assert.equal(await invokeName(admin, "admin.roots.scope", [root9.rootId, { groups: ["other"] }]), null);
	assert.equal(await code(member, "contacts.put", []), CODE.forbidden);
	assert.equal(await code(member, "echo", ["z"]), 0);
	const cfg = JSON.parse(readFileSync(join(dir, "node.json"), "utf8")) as { roots: unknown[] };
	assert.deepEqual(cfg.roots, [rootIdText(root.rootId), { id: id9, scope: { prefixes: [], groups: ["other"] } }]);

	// Restart: the scope is still there
	s.stop();
	const again = await start(t, dir);
	const a2 = await dial(t, again, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.info", "admin.roots.ls", "admin.roots.remove"] })], 1);
	assert.deepEqual(plainInfo(await invokeName(a2, "admin.roots.info", [])), scoped(["other"]));
	const m2 = await dial(t, again, [await token(4, { groups: ["ops", "other"] }, root9)], 4);
	assert.equal(await code(m2, "contacts.put", []), CODE.forbidden);
	assert.equal(await code(m2, "echo", ["w"]), 0);
	assert.equal(await invokeName(a2, "admin.roots.remove", [root9.rootId]), null);
	assert.deepEqual(await invokeName(a2, "admin.roots.ls", []), [root.rootId]);
	assert.equal(await code(m2, "echo", ["v"]), CODE.forbidden, "token of the removed root");
});

const has = (hay: Uint8Array, needle: Uint8Array) => Buffer.from(hay).includes(Buffer.from(needle));

test("invitations at A: root, create, ls without code, remove, restart, scope and revocation (EL2, EL5, EL13, EL18, EL21)", async (t) => {
	const dir = nodeDir(t, { adminRemote: true, invite: { groups: ["chat", "files"], confirm: true } });
	const s = await start(t, dir);
	s.admin.reach = { state: "public", addrs: [parseMultiaddr("/ip4/203.0.113.5/tcp/4001")] };
	const admin = await dial(t, s, [await token(1, { prefixes: ["admin."], rights: ["admin.roots.ls"] })], 1);

	const root = (await invokeName(admin, "admin.invites.root", [])) as Value[];
	assert.equal(root.length, 1);
	assert.deepEqual(root[0], s.n.inviteRoot!.rootId);
	assert.equal(readFileSync(join(dir, INVITE_DIR, INVITE_ROOT_FILE), "utf8").length, 65);
	assert.equal(((await invokeName(admin, "admin.roots.ls", [])) as Value[]).length, 1, "the invitation root is not in admin.roots.ls");

	const bads: Array<{ [k: string]: Value }> = [
		{},
		{ groups: [] },
		{ groups: ["other"] },
		{ groups: ["chat", "chat"] },
		{ groups: ["chat"], uses: 101 },
		{ groups: ["chat"], expiresS: 59 },
		{ groups: ["chat"], validS: 100 },
		{ groups: ["chat"], label: "x".repeat(65) },
		{ groups: ["chat"], x: true },
		{ groups: ["a", "b", "c", "d", "e"] },
	];
	for (const bad of bads) {
		assert.equal(await code(admin, "admin.invites.create", [bad]), CODE.badRequest, JSON.stringify(bad));
	}
	const res = (await invokeName(admin, "admin.invites.create", [{ groups: ["chat"], uses: 3, label: "Anna" }])) as { id: string; text: string; expires: number };
	const inv = parseInvite(res.text);
	assert.deepEqual(inv.peerId, s.peerId);
	assert.equal(inv.flags, INVITE_CONFIRM);
	assert.equal(inv.net, undefined);
	assert.equal(inv.addrs.length, 1);
	assert.equal(inviteId(inv.code), res.id);
	assert.equal(res.expires, inv.expires);
	assert.ok(!("omitted" in res), "every address is in it");
	assert.ok(res.expires >= Math.floor(Date.now() / 1000) + 86_400 - 5);
	// The record contains no code, only its hash
	const rec = new Uint8Array(readFileSync(join(dir, INVITE_DIR, res.id)));
	assert.ok(!has(rec, inv.code) && has(rec, inviteCodeHash(inv.code)));
	const dev = (await invokeName(admin, "admin.invites.create", [{ groups: ["files", "chat"], device: true, confirm: false, anywhere: true }])) as { id: string; text: string };
	const dinv = parseInvite(dev.text);
	assert.equal(dinv.flags, INVITE_MUTUAL | INVITE_DEVICE);
	assert.equal(dinv.net, "test");

	const ls = (await invokeName(admin, "admin.invites.ls", [])) as Array<Record<string, Value>>;
	assert.equal(ls.length, 2);
	assert.ok(ls.every((e) => !("code" in e)));
	assert.deepEqual(ls.map((e) => e.id), [res.id, dev.id].sort());
	const anna = ls.find((e) => e.id === res.id)!;
	assert.equal(anna.uses, 3);
	assert.equal(anna.label, "Anna");
	assert.equal(anna.anywhere, false);
	assert.equal(anna["valid-s"], 90 * 86_400);

	// Restart: invitations and root stay
	s.stop();
	const again = await start(t, dir);
	assert.deepEqual(again.n.inviteRoot!.rootId, s.n.inviteRoot!.rootId);
	const a2 = await dial(t, again, [await token(1, { prefixes: ["admin."] })], 1);
	assert.equal(((await invokeName(a2, "admin.invites.ls", [])) as Value[]).length, 2);
	assert.equal(await code(a2, "admin.invites.remove", ["0000000000000000"]), CODE.notFound);
	assert.equal(await code(a2, "admin.invites.remove", ["XYZ"]), CODE.badRequest);
	await invokeName(a2, "admin.invites.remove", [res.id]);
	assert.equal(((await invokeName(a2, "admin.invites.ls", [])) as Value[]).length, 1);

	// Tokens of the invitation root are valid in the scope of invite.groups only (EL3)
	await invokeName(a2, "admin.groups.set", ["chat", ["echo"], []]);
	await invokeName(a2, "admin.groups.set", ["other", [], ["contacts."]]);
	const nowS = Math.floor(Date.now() / 1000);
	const tb = await issueInviteToken(again.n.inviteRoot!, { holder: peerOf(4), groups: ["chat", "other"], node: again.peerId, validS: 3600 }, nowS);
	const b = await dial(t, again, [tb], 4);
	assert.equal(await code(b, "echo", ["x"]), 0);
	assert.equal(await code(b, "contacts.put", []), CODE.forbidden);
	// Node check: a token for another node grants nothing here
	const other = await issueInviteToken(again.n.inviteRoot!, { holder: peerOf(5), groups: ["chat"], node: peerOf(9), validS: 3600 }, nowS);
	assert.equal(await code(await dial(t, again, [other], 5), "echo", ["y"]), CODE.forbidden);
	// A revocation of the invitation root is accepted by the node
	const rev0 = (await inspectToken(tb.token, again.n.inviteRoot!.rootId)).blocks[0]!.revocationId;
	await invokeName(a2, "admin.revocations.put", [signRevocation(again.n.inviteRoot!, 1, rev0, 0)]);
	assert.equal(await code(b, "echo", ["z"]), CODE.forbidden);
});

test("invitations off: create and root give 400, ls is empty, no invites/", async (t) => {
	const dir = nodeDir(t, {});
	const s = await start(t, dir);
	const admin = await dial(t, s, [await token(1, { prefixes: ["admin."] })], 1);
	assert.equal(await code(admin, "admin.invites.create", [{ groups: ["chat"] }]), CODE.badRequest);
	assert.equal(await code(admin, "admin.invites.root", []), CODE.badRequest);
	assert.deepEqual(await invokeName(admin, "admin.invites.ls", []), []);
	assert.ok(!existsSync(join(dir, INVITE_DIR)));
});

test("an invitation names the addresses that do not fit (RF19)", async (t) => {
	const direct = "/ip4/203.0.113.5/tcp/4001";
	for (const profile of ["classic", "pq"] as const) {
		const n = await nodeFromConfig(await loadNodeConfig(join(nodeDir(t, { profile, roots: [], appKey: "alligator-test", invite: { groups: ["chat"] } }), "node.json")));
		const admin = createAdmin({ peerId: n.identity.peerId, profile, level: 0 });
		const relay = `/ip4/203.0.113.10/tcp/4100/alg-relay/${peerIdText(createIdentity(seed(8), profile).peerId)}`;
		admin.relays = [{ address: relay, reserved: true }];
		admin.reach = { state: "private", addrs: [parseMultiaddr(direct), parseMultiaddr(relay)] };
		const create = adminInviteMethods(n, admin).find((m) => m.name === "admin.invites.create")!;
		const made = async (o: { [k: string]: Value }) => {
			const r = (await create.handler!({ args: [{ groups: ["chat"], ...o }] } as unknown as Call, new AbortController().signal)) as { text: string; omitted?: string[] };
			return { in: parseInvite(r.text).addrs.map(multiaddrText), omitted: r.omitted };
		};
		const all = { in: [relay, direct], omitted: undefined };
		// profile pq: without the app key only the relay, with it both (up to 400 characters)
		assert.deepEqual(await made({}), profile === "pq" ? { in: [relay], omitted: [direct] } : all, profile);
		for (const o of ["net", "device"]) assert.deepEqual(await made({ [o]: true }), all, `${profile} ${o}`);
		if (profile === "pq") {
			// a relay with a very long name does not fit
			const far = `/dns/${"a".repeat(60)}.example/tcp/4100/alg-relay/${peerIdText(createIdentity(seed(8), profile).peerId)}`;
			admin.relays = [{ address: far, reserved: true }];
			admin.reach = { state: "private", addrs: [parseMultiaddr(direct)] };
			assert.deepEqual(await made({ device: true }), { in: [direct], omitted: [far] });
		}
		admin.relays = [];
		admin.reach = { state: "public", addrs: [parseMultiaddr(direct)] };
		assert.deepEqual(await made({ net: true }), { in: [direct], omitted: undefined }, `${profile} without a relay`);
	}
});
