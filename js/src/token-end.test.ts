/** Rights that end while a connection is open (SPEC 8.5, 8.8, 8.10, PLANUNG RE). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { type Access, createAccess, tokenRefsOf } from "./access.ts";
import { auditEntries, createAuditLog, type AuditLog } from "./audit.ts";
import { addToken, authorize, createAuthorizer, revoke, setRootScope, tokenAdmits, tokenRef, type TokenBundle } from "./authorizer.ts";
import { authorityEnd, tokenEndOf } from "./biscuit.ts";
import { fromHex } from "./bytes.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND, METHOD } from "./manifest.ts";
import { createRevocationStore } from "./revocations.ts";
import { attenuateToken, createRoot, inspectToken, issueToken } from "./roots.ts";
import { closeRpc, CODE, createService, describe, invokeName, isCallError, openStream, openStreamName, presentTokens, type RpcConn, serveRpc, streamRecv, streamResult } from "./rpc.ts";
import { goesOnUndecided } from "./rpc-rights.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const client = createIdentity(seed(1), "classic").peerId;
const server = createIdentity(seed(2), "classic").peerId;
const root = createRoot(seed(7), "classic");
const codeOf = (e: unknown) => (isCallError(e) ? e.callCode : undefined);
const forbidden = (e: unknown) => codeOf(e) === CODE.forbidden;
const DAY = 86_400_000;

/** Streams send one item and then run until somebody ends them; `ended` has the names of those that did. */
function service(ended: string[] = []) {
	const run = (name: string, id: number) => ({
		name,
		id,
		kind: KIND.output,
		stream: async (_c: unknown, _in: unknown, out: (v: string) => Promise<unknown>, signal: AbortSignal) => {
			await out("on");
			await new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }));
			ended.push(name);
			return null;
		},
	});
	const slow = (name: string, id: number, timeoutS?: number) => ({
		name,
		id,
		...(timeoutS === undefined ? {} : { describe: { timeoutS } }),
		handler: (_c: unknown, signal: AbortSignal) =>
			new Promise<null>((r) => {
				const t = setTimeout(() => r(null), 400);
				signal.addEventListener("abort", () => (clearTimeout(t), ended.push(name), r(null)), { once: true });
			}),
	});
	return createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }, slow("endless", 12, 0), slow("short", 13), run("watch", 9), run("other", 10), run("node.conn.hold", 11)]);
}

type Setup = { a: Access; audit: AuditLog; ended: string[]; dial: (tokens: TokenBundle[]) => Promise<RpcConn> };

async function setup(t: T, o: { lookMs?: number; askMs?: number; admissionMs?: number; mode?: "open" | "closed" } = {}): Promise<Setup> {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
	const a = createAccess(az, { mode: o.mode, admissionMs: o.admissionMs ?? 2000, lookMs: o.lookMs ?? 20, askMs: o.askMs ?? 3_600_000 });
	const [audit, ended, conns] = [createAuditLog(), [] as string[], [] as RpcConn[]];
	const svc = service(ended);
	const node = serveNode(svc, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, rpc: { access: a, audit, revocations: createRevocationStore([{ rootId: root.rootId }]) }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	const port = (node.address() as AddressInfo).port;
	const dial = async (tokens: TokenBundle[]) => {
		const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(1), remote: server }, { features: 0n, manifestHash: svc.manifestHash, tokenRefs: tokenRefsOf(tokens) });
		const c = serveRpc(sc, svc, { tokens });
		t.after(() => closeRpc(c));
		return c;
	};
	return { a, audit, ended, dial };
}

const token = async (rights: string[], expires = new Date(Date.now() + 30 * DAY)) => (await issueToken(root, { holder: client, rights, expires })) as TokenBundle;
/** Withdraws a token at the node, as an entry of its root does (8.8). */
const drop = async (a: Access, t: TokenBundle) => revoke(a.authorizer, [(await inspectToken(t.token, root.rootId)).blocks[0]!.revocationId]);
/** The end of a second that is at least `ms` away: tokens count whole seconds. */
const soon = (ms: number) => new Date(Math.ceil((Date.now() + ms) / 1000) * 1000);
const denied = (l: AuditLog, kind: string) => auditEntries(l).filter((e) => e.kind === kind).map((e) => e.detail);

test("the end of a token per the vectors (8.10, RE2)", () => {
	const v = JSON.parse(readFileSync(new URL("../../spec/vectors/token-end.json", import.meta.url), "utf8")) as { tokens: Array<{ name: string; token: string; end: number | null; until: number | null }> };
	assert.ok(v.tokens.length >= 12);
	for (const c of v.tokens) {
		assert.equal(tokenEndOf(fromHex(c.token)) ?? null, c.end, c.name);
		assert.equal(authorityEnd(fromHex(c.token)) ?? null, c.until, `${c.name}: until of a revocation (8.8, RE4)`);
	}
});

test("a revocation ends a running stream, one with another token goes on (8.8, RE1)", async (t) => {
	const x = await setup(t);
	const [one, two] = [await token(["watch"]), await token(["other"])];
	const c = await x.dial([one, two]);
	const [s, o] = [await openStreamName(c, "watch"), await openStreamName(c, "other")];
	for (const z of [s, o]) assert.deepEqual(await streamRecv(z), { done: false, value: "on" });
	await drop(x.a, one);
	await assert.rejects(streamRecv(s), forbidden);
	assert.deepEqual(x.ended, ["watch"], "its handler has stopped");
	assert.deepEqual(denied(x.audit, "forbidden"), ["watch"]);
	assert.equal(o.entry.st.phase, "open");
	await assert.rejects(openStreamName(c, "watch").then(streamRecv), forbidden);
});

test("a check without a decision keeps a stream running only for a short time (8.8, RE8)", async (t) => {
	const v = JSON.parse(readFileSync(new URL("../../spec/vectors/authorizer.json", import.meta.url), "utf8")) as { tokens: { slow: { token: string } } };
	const x = await setup(t);
	const one = await token(["watch"]);
	// the second token of this holder still counts, but its check never comes to an end
	const c = await x.dial([one, { token: fromHex(v.tokens.slow.token) }]);
	const s = await openStreamName(c, "watch");
	assert.deepEqual(await streamRecv(s), { done: false, value: "on" });
	await drop(x.a, one);
	await assert.rejects(streamRecv(s), forbidden);
	assert.deepEqual(x.ended, ["watch"]);
	assert.deepEqual([denied(x.audit, "busy"), denied(x.audit, "forbidden")], [["watch"], []]);
	// a busy computer: twice in a row is no reason to end it
	const w = { undecided: 0 };
	const looks = (["busy", "busy", "allow", "busy", "busy", "busy"] as const).map((r) => goesOnUndecided(w, r));
	assert.deepEqual(looks, [true, true, false, true, true, false]);
	assert.equal(goesOnUndecided({ undecided: 0 }, "deny"), false);
});

test("a stream ends with its token, and nothing is kept in the cache beyond it (8.5, RE1, RE3)", async (t) => {
	const x = await setup(t, { askMs: 50 });
	const end = soon(1000);
	const c = await x.dial([await token(["watch"], end)]);
	const s = await openStreamName(c, "watch");
	assert.deepEqual(await streamRecv(s), { done: false, value: "on" });
	await assert.rejects(streamRecv(s), forbidden);
	assert.ok(Date.now() >= end.getTime() && Date.now() < end.getTime() + 2000, "at its end");
	const facts = { peer: client, method: "watch", kind: KIND.output, args: [] };
	assert.equal(authorize(x.a.authorizer, { ...facts, now: new Date() }).allow, false);
});

test("without a token that holds nobody is admitted any more, a new one brings it back (8.10, RE2)", async (t) => {
	const x = await setup(t);
	const old = await token(["echo"]);
	const c = await x.dial([old]);
	assert.ok(await describe(c));
	const hold = await openStreamName(c, "node.conn.hold");
	assert.deepEqual(await streamRecv(hold), { done: false, value: "on" });
	await drop(x.a, old);
	await assert.rejects(describe(c), forbidden);
	await assert.rejects(invokeName(c, "echo", ["x"]), forbidden);
	await assert.rejects(streamRecv(hold), forbidden, "also a stream that needs no right");
	assert.deepEqual(denied(x.audit, "rejected"), ["admission"], "written down once");
	const fresh = await token(["echo"]);
	c.own.set(Buffer.from(tokenRef(fresh.token)).toString("hex"), fresh);
	await presentTokens(c, [fresh]);
	assert.equal(await invokeName(c, "echo", ["again"]), "again");
	assert.ok(await describe(c));
});

test("whose token holds again is admitted again (8.10, RE10)", async (t) => {
	const x = await setup(t);
	const c = await x.dial([await token(["echo"])]);
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	const scope = (maxDays?: number) => setRootScope(x.a.authorizer, root.rootId, { prefixes: [""], groups: [], maxDays });
	scope(7); // as with a clock that is wrong: the token itself stays as it is
	// the first call after that is already the one that everybody may make (8.8)
	const s = await openStream(c, METHOD.revocations, KIND.output, [root.rootId, 0]);
	assert.equal(await streamResult(s), 0);
	assert.deepEqual(denied(x.audit, "rejected"), ["admission"]);
	await assert.rejects(invokeName(c, "echo", ["b"]), forbidden);
	scope();
	assert.equal(await invokeName(c, "echo", ["c"]), "c");
	assert.ok(await describe(c));
	// and it can be lost again
	scope(7);
	await assert.rejects(invokeName(c, "echo", ["d"]), forbidden);
});

test("a call without a maximum duration ends with its right, one with it runs to its end (8.8, RE11)", async (t) => {
	const x = await setup(t);
	const tok = await token(["endless", "short"]);
	const c = await x.dial([tok]);
	const calls = [invokeName(c, "endless", []), invokeName(c, "short", [])];
	const done = Promise.allSettled(calls);
	await new Promise((r) => setTimeout(r, 50));
	await drop(x.a, tok);
	const [endless, short] = await done;
	assert.equal(endless!.status === "rejected" && codeOf(endless!.reason), CODE.forbidden);
	assert.deepEqual(short, { status: "fulfilled", value: null });
	assert.deepEqual(x.ended, ["endless"]);
});

test("an expired token admits nobody (8.10, RE2)", async (t) => {
	const x = await setup(t, { admissionMs: 200 });
	const c = await x.dial([await token(["echo"], new Date(Date.now() - 5000))]);
	await assert.rejects(describe(c), (e) => codeOf(e) === CODE.connectionLost);
	// open: `$describe` as before, and a stream that needs no right goes on
	const y = await setup(t, { mode: "open", askMs: 20 });
	const o = await y.dial([]);
	assert.ok(await describe(o));
	const hold = await openStreamName(o, "node.conn.hold");
	assert.deepEqual(await streamRecv(hold), { done: false, value: "on" });
	await new Promise((r) => setTimeout(r, 150));
	assert.deepEqual(y.ended, []);
});

test("a root with maxDays admits only with a token that ends in time (8.12, RE2)", async (t) => {
	const until = (days: number) => new Date(Date.now() + days * DAY);
	const long = await token(["echo"], until(20));
	const cases: Array<[string, TokenBundle, boolean]> = [
		["5 days", await token(["echo"], until(5)), true],
		["20 days", long, false],
		// the holder shortens it itself: tomorrow it could do so again
		["20 days, a copy with 5", { token: await attenuateToken(long.token, root.rootId, { expires: until(5) }) }, false],
	];
	for (const [what, tok, ok] of cases) {
		const x = await setup(t);
		x.a.authorizer.roots[0]!.scope = { prefixes: [""], groups: [], maxDays: 7 };
		assert.equal(addToken(x.a.authorizer, client, tok), "ok");
		assert.equal(tokenAdmits(x.a.authorizer, client), ok, what);
		assert.equal(authorize(x.a.authorizer, { peer: client, method: "echo", kind: 0, now: new Date() }).allow, ok, what);
	}
});
