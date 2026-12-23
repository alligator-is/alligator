import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type AddressInfo } from "node:net";
import { test } from "node:test";
import { createAccess, createTokenStore, tokenRefsOf } from "./access.ts";
import { createAuthorizer, type TokenBundle } from "./authorizer.ts";
import {
	audit,
	auditEntries,
	auditEntryFromValue,
	auditEntryValue,
	auditPseudonym,
	canonicalIp,
	createAuditLog,
	DAY_MS,
	pruneAudit,
	readAudit,
	startAuditTimer,
	truncateIp,
	type AuditLog,
} from "./audit.ts";
import { fromHex, toHex } from "./bytes.ts";
import { decodeSequence, decodeValue, encodeValue } from "./cbor.ts";
import { createIdentity } from "./identity.ts";
import { DEFAULT_LIMITS, serveNode } from "./limits.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createRoot, issueToken } from "./roots.ts";
import { closeRpc, CODE, createService, invokeName, isCallError, notifyName, serveRpc, type RpcConn } from "./rpc.ts";
import { connectHello, send, type AcceptOptions } from "./transport.ts";

type Vectors = {
	logKey: string;
	pseudonyms: Array<{ peerId: string; pseudonym: string }>;
	ips: Array<{ input: string; canonical: string | null; truncated: string | null }>;
	entries: Array<{ time: number; kind: string; peer: string | null; ip: string | null; detail: string; cbor: string }>;
	log: { rate: number; steps: Array<Record<string, any>> };
};
const v: Vectors = JSON.parse(readFileSync(new URL("../../spec/vectors/audit.json", import.meta.url), "utf8"));

test("vectors: pseudonyms, IP addresses, entries", () => {
	const key = fromHex(v.logKey);
	for (const p of v.pseudonyms) assert.equal(toHex(auditPseudonym(key, fromHex(p.peerId))), p.pseudonym);
	for (const x of v.ips) {
		assert.equal(canonicalIp(x.input) ?? null, x.canonical, x.input);
		if (x.canonical) assert.equal(truncateIp(x.canonical), x.truncated, x.input);
	}
	for (const e of v.entries) {
		const entry = { time: e.time, kind: e.kind as "forbidden", peer: e.peer ? fromHex(e.peer) : null, ip: e.ip, detail: e.detail };
		assert.equal(toHex(encodeValue(auditEntryValue(entry))), e.cbor);
		assert.deepEqual(auditEntryFromValue(decodeValue(fromHex(e.cbor))), entry);
	}
	assert.equal(auditEntryFromValue([1, "unknown", null, null, ""]), undefined);
	assert.equal(auditEntryFromValue([1, "conn", new Uint8Array(15), null, ""]), undefined);
	assert.equal(auditEntryFromValue([-0, "conn", null, null, ""]), undefined, "time as float -0.0");
});

function runSteps(log: AuditLog, clock: { now: number }): void {
	for (const s of v.log.steps) {
		if (s.add) {
			clock.now = s.at;
			const r = audit(log, s.add.kind, { peer: s.add.peer ? fromHex(s.add.peer) : undefined, ip: s.add.ip ?? undefined, detail: s.add.detail }, s.at);
			assert.equal(r, s.expect, JSON.stringify(s.add));
		} else if (s.prune !== undefined) {
			clock.now = s.prune;
			pruneAudit(log, s.prune);
		} else assert.deepEqual(auditEntries(log).map((e) => toHex(encodeValue(auditEntryValue(e)))), s.entries);
	}
}

test("vectors: sequence with rate limit and retention periods", () => {
	const clock = { now: v.log.steps[0]!.at as number };
	runSteps(createAuditLog({ rate: v.log.rate, key: fromHex(v.logKey), now: () => clock.now }), clock);
});

test("on disk: daily files, truncation, deletion, log-key", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-audit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const clock = { now: v.log.steps[0]!.at as number };
	const log = createAuditLog({ dir, rate: v.log.rate, key: fromHex(v.logKey), now: () => clock.now });
	const t0 = clock.now;
	// the first seven steps (up to before the first listing)
	for (const s of v.log.steps.slice(0, 7)) audit(log, s.add.kind, { peer: s.add.peer ? fromHex(s.add.peer) : undefined, ip: s.add.ip ?? undefined, detail: s.add.detail }, s.at);
	assert.deepEqual(readdirSync(dir).sort(), ["2027-01-01", "keys"]);
	const onDisk = () => decodeSequence(readFileSync(join(dir, "2027-01-01"))).map((x) => toHex(encodeValue(x)));
	assert.deepEqual(onDisk(), v.log.steps[7]!.entries);
	// The file outlives the day: truncation once entries are older than 7 days.
	pruneAudit(log, t0 + 7 * DAY_MS + 25);
	assert.deepEqual(onDisk(), v.log.steps[11]!.entries);
	// log-key survives a restart
	const again = createAuditLog({ dir, now: () => t0 + 8 * DAY_MS });
	assert.deepEqual(again.keys.map((k) => toHex(k.key)), [v.logKey]);
	// After more than 30 days: entries gone, daily file deleted; the next entry gets a new key.
	pruneAudit(again, t0 + 31 * DAY_MS + 1);
	assert.deepEqual(readdirSync(dir).sort(), ["keys"]);
	audit(again, "forbidden", { peer: new Uint8Array(34), detail: "echo" }, t0 + 31 * DAY_MS + 2);
	assert.equal(again.keys.length, 2);
	assert.notEqual(toHex(again.keys[1]!.key), v.logKey);
	// The old key stays until the entries of its period are gone (30 days after its end).
	pruneAudit(again, t0 + 31 * DAY_MS + 2 + 30 * DAY_MS + 1);
	assert.equal(again.keys.length, 1);
	// Broken tail (write aborted): cut off during cleanup, even on the same day,
	// so that later entries stay readable. A file without a readable entry is deleted.
	const t1 = Date.parse("2027-04-01T00:00:00Z");
	const ok = encodeValue(auditEntryValue({ time: t1 + 1, kind: "forbidden", peer: null, ip: null, detail: "echo" }));
	writeFileSync(join(dir, "2027-04-01"), Buffer.concat([ok, new Uint8Array([0x85, 0xff])]));
	writeFileSync(join(dir, "2027-04-02"), new Uint8Array([0x85, 0xff]));
	pruneAudit(again, t1 + DAY_MS + 3_600_000);
	assert.deepEqual(new Uint8Array(readFileSync(join(dir, "2027-04-01"))), ok);
	assert.ok(!readdirSync(dir).includes("2027-04-02"));
});

test("retention without new entries: timer cleans up after 24 h (14.3)", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-audit-timer-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let now = Date.parse("2027-01-01T00:00:00Z");
	t.mock.timers.enable({ apis: ["setInterval"] });
	const log = createAuditLog({ dir, now: () => now });
	const stop = startAuditTimer(log);
	audit(log, "forbidden", { ip: "192.0.2.1", detail: "echo" }, now);
	now += 8 * DAY_MS;
	t.mock.timers.tick(3_600_000);
	assert.equal(readAudit(log)[0]!.ip, "192.0.2.0/24", "IP truncated after 7 days");
	stop();
});

// ---- entries from real connections ----

type T = { after: (f: () => void) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const client = createIdentity(seed(1), "classic").peerId;
const server = createIdentity(seed(2), "classic").peerId;
const root = createRoot(seed(7), "classic");
const clientCfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: server };
const acceptOpts: AcceptOptions = { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 };
const service = createService([
	{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
	{ name: "secret", id: 9, handler: () => "secret" },
	{ name: "notice", id: 10, kind: 4, handler: () => null },
]);

async function start(t: T, log: AuditLog, limits = DEFAULT_LIMITS): Promise<number> {
	const az = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId] });
	const conns: RpcConn[] = [];
	const node = serveNode(service, { accept: acceptOpts, limits, rpc: { access: createAccess(az, { store: createTokenStore(), admissionMs: 1000 }), audit: log }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => {
		for (const c of conns) closeRpc(c);
		node.close();
	});
	return (node.address() as AddressInfo).port;
}

async function dial(t: T, port: number, tokens: TokenBundle[], cfg = clientCfg): Promise<RpcConn> {
	const sc = await connectHello({ host: "127.0.0.1", port }, cfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, service, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("entries: 403, NOTIFY, invalid token, admission deadline, rejected connection", async (t) => {
	const log = createAuditLog();
	const port = await start(t, log, { ...DEFAULT_LIMITS, handshakeRate: 2 });
	const tok = (await issueToken(root, { holder: client, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) })) as TokenBundle;
	const foreign = (await issueToken(createRoot(seed(9), "classic"), { holder: client, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) })) as TokenBundle;
	// Three handshakes right after each other so that the third surely falls into the same second
	// (rate per IP), even when the whole suite runs in parallel.
	const c = await dial(t, port, [tok, foreign]);
	// other peer without token: deadline 300 ms, then closed
	await dial(t, port, [], { ...clientCfg, seed: seed(3) });
	const s = connect(port, "127.0.0.1");
	s.on("error", () => {});
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	await assert.rejects(invokeName(c, "secret"), (e) => isCallError(e) && e.callCode === CODE.forbidden);
	await notifyName(c, "notice");
	await wait(1300); // deadline 1 s for the peer without token (under load, loading the tokens takes time)
	s.destroy();
	const got = auditEntries(log).map((e) => [e.kind, e.peer && toHex(e.peer), e.ip, e.detail]);
	const key = log.keys.at(-1)!.key;
	const pseudo = toHex(auditPseudonym(key, client));
	assert.deepEqual(
		got.sort(),
		[
			["forbidden", pseudo, null, "secret"],
			["forbidden", pseudo, null, "notice"],
			["token", pseudo, null, "root"],
			["rejected", toHex(auditPseudonym(key, createIdentity(seed(3), "classic").peerId)), "127.0.0.1", "admission"],
			["rejected", null, "127.0.0.1", "rate"],
		].sort(),
	);
	// The plaintext peer ID appears nowhere in the log.
	assert.ok(!auditEntries(log).some((e) => e.peer && toHex(e.peer).includes(toHex(client).slice(4, 20))));
});

test("entries: connection errors (length 0 and broken frame)", async (t) => {
	const log = createAuditLog();
	const port = await start(t, log);
	const tok = (await issueToken(root, { holder: client, rights: ["echo"], expires: new Date(Date.now() + 86_400_000) })) as TokenBundle;
	const c = await dial(t, port, [tok]);
	assert.equal(await invokeName(c, "echo", ["a"]), "a");
	c.sc.socket.write(new Uint8Array([0, 0])); // length 0 (5.1)
	await wait(200);
	const c2 = await dial(t, port, [tok]);
	assert.equal(await invokeName(c2, "echo", ["b"]), "b");
	send(c2.sc, new Uint8Array([0xff])); // not a valid frame
	await wait(200);
	const got = auditEntries(log).map((e) => [e.kind, e.ip, e.detail]);
	assert.deepEqual(got, [
		["conn", "127.0.0.1", "transport"],
		["conn", "127.0.0.1", "protocol"],
	]);
});
