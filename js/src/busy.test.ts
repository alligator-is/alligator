/**
 * A check of the rights that takes too long is no missing right: `429` `busy`, and it holds nobody
 * else up (SPEC 8.5, 9.2, PLANUNG HL1 to HL3, HL10). The same cases in go/busy_test.go and rust/tests/busy.rs.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, createTokenStore, tokenRefsOf } from "./access.ts";
import { auditEntries, createAuditLog } from "./audit.ts";
import { addToken, authorize, type Authorizer, BUSY_CHECKS, BUSY_SHARE, BUSY_WINDOW_MS, busyLimited, COSTLY_SHARE, createAuthorizer, holdsValidToken, sweepBusyChecks, type TokenBundle } from "./authorizer.ts";
import { fromHex } from "./bytes.ts";
import { monotonicNow } from "./clock.ts";
import { createIdentity } from "./identity.ts";
import { DEFAULT_LIMITS, serveNode } from "./limits.ts";
import { closeRpc, createService, invokeName, isCallError, notifyName, serveRpc, type RpcConfig, type RpcConn } from "./rpc.ts";
import { createRoot, issueToken, issueTokenCode } from "./roots.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void) => void };
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/authorizer.json", import.meta.url), "utf8")) as { peers: Record<string, string>; tokens: Record<string, { token: string }> };
const bundle = (name: string): TokenBundle => ({ token: fromHex(v.tokens[name]!.token) });
const seed = (n: number) => new Uint8Array(32).fill(n);
const root = createRoot(seed(7), "classic");
const client = createIdentity(seed(1), "classic").peerId;
const other = createIdentity(seed(2), "classic").peerId;
const server = createIdentity(seed(5), "classic").peerId;
const now = new Date("2027-01-01T00:00:00Z");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const make = () => createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
const ask = (az: Authorizer, peer: Uint8Array, method: string) => authorize(az, { peer, method, kind: 0, args: [], now });

test("a check that never ends is ended, and a peer gets only so many of them (HL2, HL10)", async () => {
	const az = await make();
	assert.equal(addToken(az, client, bundle("slow")), "ok");
	assert.equal(addToken(az, other, bundle("p2")), "ok");
	// 200^3 combinations: without a limit of steps this takes 10 s and more
	const from = performance.now();
	assert.deepEqual(ask(az, client, "echo"), { allow: false, cached: false, busy: true });
	const one = performance.now() - from;
	assert.ok(one < 1000, `${one} ms`);
	for (let i = 0; i < 500; i++) assert.equal(ask(az, client, "echo").busy, true);
	// counted, not timed: how long they take depends on the computer (PLANUNG CI30)
	const counters = [...az.busy.values()];
	assert.ok(counters.length === 1 && counters[0]!.n <= BUSY_CHECKS, JSON.stringify(counters));
	// on a slow computer the window is longer
	sweepBusyChecks(az, performance.timeOrigin + performance.now() + 60 * BUSY_WINDOW_MS);
	assert.equal(az.busy.size, 0);
	// nobody else is limited by it
	for (let i = 0; i <= BUSY_CHECKS; i++) ask(az, client, "echo");
	assert.notEqual(ask(az, other, "secret").allow, true);
	assert.equal(az.busy.has("x"), false);
});

test("slow checks are limited by their time, however few they are (HL20)", () => {
	const at = (n: number, ms: number, now: number) => busyLimited({ from: 1000, n, ms }, now);
	assert.equal(at(BUSY_CHECKS - 1, 249, 1500), false);
	assert.equal(at(BUSY_CHECKS, 40, 1999), true);
	assert.equal(at(BUSY_CHECKS, 40, 2000), false);
	// one check of 400 ms: the next one after 1600 ms, so a quarter of the time
	assert.equal(at(1, 400, 2599), true);
	assert.equal(at(1, 400, 2600), false);
});

test("a decision that costs much counts, even if it ends in time (TK4)", async () => {
	const at = (timeMs: number) => createAuthorizer({ profile: "classic", node: server, roots: [root.rootId], limits: { timeMs, facts: 10_000 } });
	const measure = await at(10_000);
	assert.equal(addToken(measure, other, bundle("join")), "ok");
	const times = Array.from({ length: 6 }, (_, i) => {
		const from = performance.now();
		assert.deepEqual(ask(measure, other, `m${i}`), { allow: false, cached: false, busy: false });
		return performance.now() - from;
	});
	assert.equal(measure.busy.size, 0, "far below a fifth of 10 s");
	// a limit at which this token takes about a quarter of the time
	let limit = Math.ceil(Math.min(...times) * 4);
	const withLimit = async () => {
		const az = await at(limit);
		assert.equal(addToken(az, other, bundle("join")), "ok");
		return az;
	};
	let az = await withLimit();
	let asked = 0;
	// not the first `busy`: on a loaded computer that may be a single check that took too long
	const full = () => [...az.busy.values()].some((w) => busyLimited(w, monotonicNow()));
	while (!full() && asked < 100_000) {
		const from = performance.now();
		ask(az, other, `n${asked++}`);
		const next = Math.ceil((performance.now() - from) * 4);
		// the computer was busy while measuring and is faster now: once more, with a limit for that
		if (next * COSTLY_SHARE < limit * 4 && next < limit) {
			limit = next;
			az = await withLimit();
			asked = 0;
		}
	}
	const w = [...az.busy.values()][0]!;
	assert.ok(asked > 1, "not after the first");
	assert.ok(w.ms * BUSY_SHARE >= BUSY_WINDOW_MS, `after a quarter of a second: ${w.ms} ms, ${asked} calls`);
	assert.ok(w.n < BUSY_CHECKS, `${w.n} of them reached the limit`);
});

test("a slow token does not hide a good one of the same call, only the next call is limited (HL20)", async () => {
	// as on a slow computer: this check alone takes longer than all of a window may
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId], limits: { timeMs: 200 } });
	assert.equal(addToken(az, client, bundle("slow")), "ok");
	const good = (await issueToken(root, { holder: client, rights: ["echo"], expires: new Date("2027-02-01T00:00:00Z") })) as TokenBundle;
	assert.equal(addToken(az, client, good), "ok");
	assert.deepEqual(ask(az, client, "echo"), { allow: true, cached: false, busy: false });
	assert.deepEqual(ask(az, client, "other"), { allow: false, cached: false, busy: true });
});

const service = createService([
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{ name: "notice", id: 10, kind: 4, handler: () => assert.fail("must not run") },
]);

async function dial(t: T, port: number, rpc: RpcConfig, tokens: TokenBundle[]): Promise<RpcConn> {
	const hello = { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) };
	const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(1), remote: server }, hello);
	const c = serveRpc(sc, service, { tokens, ...rpc });
	t.after(() => closeRpc(c));
	return c;
}

test("whether a peer holds a valid token is asked for many methods at once: slow tokens end at the same limit (NS13)", async () => {
	const az = await make();
	assert.equal(addToken(az, client, bundle("slow")), "ok");
	const calls = Array.from({ length: 800 }, (_, i) => ({ method: `m${i}`, kind: 0, args: [] }));
	const from = performance.now();
	assert.equal(holdsValidToken(az, client, now, calls), false);
	const took = performance.now() - from; // each of them alone may take 5 ms, and once more
	assert.ok(took < 4000, `${took} ms`); // for all 800 it would be 4 s and more
	// a good one behind it is found all the same, also one that is only for one of the last methods
	const later = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId], limits: { timeMs: 500 } });
	const only = `holder(hex:${Buffer.from(client).toString("hex")}); right("m30"); check if method("m30"); check if time($t), $t < 2027-02-01T00:00:00Z;`;
	for (const b of [bundle("slow"), await issueTokenCode(root, only)]) assert.equal(addToken(later, client, b), "ok");
	assert.deepEqual([holdsValidToken(later, client, now, calls.slice(0, 40)), holdsValidToken(later, client, now, calls.slice(0, 30))], [true, false]);
});

test("over a connection: 429 busy instead of 403, an own kind in the log, NOTIFY stays silent (HL1, HL3)", async (t) => {
	const log = createAuditLog({});
	const access = createAccess(await make(), { store: createTokenStore(), admissionMs: 1000, mode: "closed" });
	const conns: RpcConn[] = [];
	const accept = { handshake: { profile: "classic" as const, appKey: "test", seed: seed(5) }, failureDelayMs: 0 };
	const node = serveNode(service, { accept, limits: DEFAULT_LIMITS, rpc: { access, audit: log }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	const port = (node.address() as AddressInfo).port;
	const c = await dial(t, port, {}, [bundle("slow")]);
	const busy = (e: unknown) => isCallError(e) && e.callCode === 429 && e.callMessage === "busy";
	await assert.rejects(invokeName(c, "echo", ["hi"]), busy);
	await notifyName(c, "notice", []);
	await assert.rejects(Promise.all(Array.from({ length: 20 }, () => invokeName(c, "echo", ["hi"]))), busy);
	for (let i = 0; i < 100 && !auditEntries(log).some((e) => e.detail === "notice"); i++) await wait(10);
	assert.deepEqual([...new Set(auditEntries(log).map((e) => `${e.kind} ${e.detail}`))].sort(), ["busy echo", "busy notice"]);
	// with a token whose check ends the same peer is served, whatever the other one costs
	const good = (await issueToken(root, { holder: client, rights: ["echo"], expires: new Date(Date.now() + 3_600_000) })) as TokenBundle;
	await wait(BUSY_WINDOW_MS);
	const d = await dial(t, port, {}, [good]);
	let got: unknown;
	for (let i = 0; i < 20 && got !== "hi"; i++) got = await invokeName(d, "echo", ["hi"]).catch(() => wait(100)); // the test computer may be busy
	assert.equal(got, "hi");
});
