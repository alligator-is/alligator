/** Accesses in the audit log, `log.access` (SPEC 9.3, PLANUNG LF10 to LF13). */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, createTokenStore, tokenRefsOf } from "./access.ts";
import { type AuditLog, audit, auditDays, auditEntries, auditPseudonym, createAuditLog, DAY_MS, pruneAudit, readAudit, readAuditDay } from "./audit.ts";
import { createAuthorizer, type TokenBundle } from "./authorizer.ts";
import { toHex } from "./bytes.ts";
import { createIdentity } from "./identity.ts";
import { DEFAULT_LIMITS, serveNode } from "./limits.ts";
import { createRoot, issueToken } from "./roots.ts";
import { sendFrame } from "./rpc-calls.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, notifyName, presentTokens, serveRpc, type RpcConn, type RpcConfig } from "./rpc.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (n: number) => new Uint8Array(32).fill(n);
const root = createRoot(seed(5), "classic");
const client = createIdentity(seed(1), "classic").peerId;
const server = createIdentity(seed(2), "classic").peerId;
const T0 = Date.parse("2027-01-01T12:00:00Z");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tempDir(t: T): string {
	const dir = mkdtempSync(join(tmpdir(), "alligator-audit-access-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const shown = (log: AuditLog) => auditEntries(log).map((e) => [e.kind, e.ip, e.detail]);

test("off is off: nothing is written, not even a folder", (t) => {
	const dir = tempDir(t);
	const log = createAuditLog({ dir, now: () => T0 });
	assert.equal(audit(log, "open", { peer: client, ip: "192.0.2.7", detail: "in" }), "off");
	assert.equal(audit(log, "call", { peer: client, detail: "echo" }), "off");
	assert.deepEqual(readAudit(log), []);
	assert.equal(existsSync(join(dir, "access")), false);
});

test("many accesses displace nothing: own rate, own bytes per day, own memory (LF12)", (t) => {
	const dir = tempDir(t);
	const log = createAuditLog({ dir, access: true, rate: 5, dayBytes: 300, now: () => T0 });
	const put = (kind: "call" | "forbidden", at: number) => audit(log, kind, { peer: client, detail: "contacts.put" }, at);
	// rate: the sixth of a second is too many, but only for accesses
	for (let i = 0; i < 20; i++) assert.equal(put("call", T0 + i), i < 5 ? "ok" : "dropped");
	assert.equal(put("forbidden", T0 + 30), "ok");
	// day: accesses until nothing fits any more
	for (let s = 1; s < 10; s++) put("call", T0 + s * 1000);
	assert.equal(put("call", T0 + 11_000), "dropped");
	assert.equal(put("forbidden", T0 + 11_000), "ok");
	const kinds = readAudit(log).map((e) => e.kind);
	assert.equal(kinds.filter((k) => k === "forbidden").length, 2);
	// the next day says how many accesses are missing, with its own text
	assert.equal(put("call", T0 + DAY_MS), "ok");
	const next = readAudit(log, T0 + DAY_MS - 1).map((e) => [e.kind, e.detail]);
	assert.equal(next[0]![0], "dropped");
	assert.match(next[0]![1]!, /^\d+ access$/);
	assert.deepEqual(next[1], ["call", "contacts.put"]);
	assert.equal(next.length, 2, "nothing dropped among the refused ones");
	assert.deepEqual(readdirSync(join(dir, "access")).sort(), ["2027-01-01", "2027-01-02"]);
});

test("both parts are read together by time and follow the same periods (LF13)", (t) => {
	const dir = tempDir(t);
	const clock = { now: T0 };
	const open = (access: boolean) => createAuditLog({ dir, keepDays: 10, ipDays: 2, access, now: () => clock.now });
	let log = open(true);
	audit(log, "forbidden", { peer: client, detail: "a" }, T0);
	audit(log, "open", { peer: client, ip: "192.0.2.7", detail: "in" }, T0);
	audit(log, "call", { peer: client, detail: "b" }, T0 + 2);
	audit(log, "forbidden", { peer: client, detail: "c" }, T0 + 1);
	audit(log, "call", { peer: client, detail: "d" }, T0 + DAY_MS);
	const details = (l: AuditLog) => readAudit(l).map((e) => e.detail);
	assert.deepEqual(details(log), ["a", "in", "c", "b", "d"]);
	assert.deepEqual(auditEntries(log).map((e) => e.detail), ["a", "in", "c", "b", "d"]);
	assert.deepEqual(auditDays(log), ["2027-01-01", "2027-01-02"]);
	assert.deepEqual(readAuditDay(log, "2027-01-02").map((e) => e.detail), ["d"]);
	// switched off: what is there stays readable and goes when it is due
	clock.now = T0 + 3 * DAY_MS;
	log = open(false);
	assert.equal(audit(log, "call", { detail: "e" }), "off");
	assert.equal(readAudit(log).find((e) => e.kind === "open")!.ip, "192.0.2.0/24");
	clock.now = T0 + 12 * DAY_MS;
	pruneAudit(log, clock.now);
	assert.deepEqual(readAudit(log), []);
	assert.deepEqual(readdirSync(join(dir, "access")), ["truncated"]);
});

const service = createService([
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null, describe: { args: { t: "tuple", elems: [{ t: "str" }] } } },
	{ name: "secret", id: 9, handler: () => "secret" },
	{ name: "notice", id: 10, kind: 4, handler: () => null },
	{ name: "admin.status", id: 40, handler: () => "ok" },
	{ name: "node.nat.observed", id: 60, handler: () => "ok" },
]);

async function start(t: T, rpc: RpcConfig): Promise<number> {
	const conns: RpcConn[] = [];
	const accept = { handshake: { profile: "classic" as const, appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
	const node = serveNode(service, { accept, limits: DEFAULT_LIMITS, rpc, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	return (node.address() as AddressInfo).port;
}

async function dial(t: T, port: number, tokens: TokenBundle[], rpc: RpcConfig = {}): Promise<RpcConn> {
	const hello = { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) };
	const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(1), remote: server }, hello);
	const c = serveRpc(sc, service, { tokens, ...rpc });
	t.after(() => closeRpc(c));
	return c;
}

const access = async (mode: "closed" | "open" = "closed") =>
	createAccess(await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] }), { store: createTokenStore(), admissionMs: 1000, mode });
const token = async (...rights: string[]) => (await issueToken(root, { holder: client, rights, expires: new Date(Date.now() + DAY_MS) })) as TokenBundle;

test("closed mode: one entry per admitted connection and accepted call, never an argument (LF11)", async (t) => {
	const dir = tempDir(t);
	const log = createAuditLog({ dir, access: true });
	const port = await start(t, { access: await access(), audit: log });
	const c = await dial(t, port, [await token("echo", "notice", "admin.status")]);
	assert.equal(await invokeName(c, "echo", ["a private text"]), "a private text");
	await assert.rejects(invokeName(c, "echo", [5]), (e) => isCallError(e) && e.callCode === CODE.badRequest);
	// a later millisecond than echo: at the same time the other entries come before the accesses (9.3)
	await wait(20);
	await assert.rejects(invokeName(c, "secret", ["another secret"]), (e) => isCallError(e) && e.callCode === CODE.forbidden);
	await notifyName(c, "notice", ["quiet words"]);
	assert.equal(await invokeName(c, "admin.status"), "ok");
	assert.equal(await invokeName(c, "node.nat.observed"), "ok");
	assert.deepEqual(shown(log), [
		["open", "127.0.0.1", "in"],
		["call", null, "echo"],
		["forbidden", null, "secret"],
		["call", null, "notice"],
		["call", null, "admin.status"],
	]);
	const pseudonym = toHex(auditPseudonym(log.keys.at(-1)!.key, client));
	assert.ok(auditEntries(log).every((e) => toHex(e.peer!) === pseudonym));
	// not in the files either: no argument, no result, no peer ID
	const files = [dir, join(dir, "access")].flatMap((d) => readdirSync(d, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(d, f.name))));
	for (const secret of ["a private text", "another secret", "quiet words"].map((s) => Buffer.from(s)).concat(Buffer.from(client))) {
		assert.ok(files.length >= 3 && files.every((f) => !f.includes(secret)));
	}
});

test("a peer without a token is not admitted: no entry until it presents one", async (t) => {
	const log = createAuditLog({ access: true });
	const port = await start(t, { access: await access(), audit: log });
	const c = await dial(t, port, []);
	const answer = invokeName(c, "echo", ["x"]);
	await wait(100);
	assert.deepEqual(shown(log), []);
	await presentTokens(c, [await token("echo")]);
	assert.equal(await answer, "x");
	assert.deepEqual(shown(log), [["open", "127.0.0.1", "in"], ["call", null, "echo"]]);
});

test("open mode, own connections and the local transport", async (t) => {
	const log = createAuditLog({ access: true });
	const own = createAuditLog({ access: true });
	const port = await start(t, { access: await access("open"), audit: log });
	// it counts at the other side from its first message on
	sendFrame(await dial(t, port, [], { access: await access("open"), audit: own }), { type: "pad", bytes: new Uint8Array(0) });
	// without access checks, as over the local transport (11.1)
	const local = createAuditLog({ access: true });
	const c = await dial(t, await start(t, { audit: local }), []);
	assert.equal(await invokeName(c, "admin.status"), "ok");
	await wait(50);
	assert.deepEqual(shown(log), [["open", "127.0.0.1", "in"]]);
	assert.deepEqual(shown(own), [["open", "127.0.0.1", "out"]]);
	assert.deepEqual(shown(local).map(([kind, , detail]) => [kind, detail]), [["open", "local"], ["call", "admin.status"]]);
});
