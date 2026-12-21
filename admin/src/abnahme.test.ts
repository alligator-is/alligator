/**
 * Phase 3b acceptance (PLANUNG 5b.2): a fresh root and three fresh nodes (JS, Go,
 * Rust), set up and managed only with `alligator` (then `alligator-admin`).
 *
 * 1. Set up the network, issue a token, call allowed, revoke the token, then 403.
 * 2. `admin.roots.*` and `admin.config.set` not reachable over the network, not even with
 *    `right_prefix("admin.")`.
 * 3. Every `admin.*` method answers the same in all three languages (same CBOR bytes for
 *    the same state) and rejects invalid arguments with `ERROR 400`.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ADMIN_DESCRIBE,
	call,
	closeRpc,
	createRoot,
	connectHello,
	createService,
	describe,
	encodeValue,
	isCallError,
	LOCAL_PIPE_PREFIX,
	parsePeerIdText,
	parseRootIdText,
	type RpcConn,
	serveRpc,
	source,
	toHex,
	type Value,
} from "@alligator/core";
import { makeIo, PEERS, startNode, stopNode } from "./testkit.ts";

const LANGS = Object.keys(PEERS);
const CLIENT = createService([]);
const SEED = new Uint8Array(32).fill(9); // fixed seed of the raw client: same peer ID everywhere

/** Result of a call as text: `ok <CBOR hex>` or `<code> <message>`. */
async function outcome(c: RpcConn, m: string, args: Value[], mask?: (v: Value) => Value): Promise<string> {
	const kind = ADMIN_DESCRIBE[m]?.item === undefined ? 0 : 2;
	try {
		let v: Value;
		if (kind === 2) {
			const s = source(c, m, args);
			const items: Value[] = [];
			for await (const x of s) items.push(x);
			v = [items, await s.result];
		} else v = await call(c, m, args);
		return `ok ${toHex(encodeValue(mask ? mask(v) : v))}`;
	} catch (e) {
		if (isCallError(e)) return `${e.callCode} ${e.callMessage ?? ""}`.trim();
		throw e;
	}
}

/** Fields that necessarily differ between nodes (time, own peer ID, log key). */
function maskStatus(v: Value): Value {
	const { "peer-id": _p, "uptime-s": _l, ...rest } = v as { [k: string]: Value };
	return rest;
}
function maskPeers(v: Value): Value {
	const [items, n] = v as [Value[], Value];
	return [items.map((x) => ({ ...(x as { [k: string]: Value }), since: 0 })), n];
}
function maskLog(v: Value): Value {
	const [items, n] = v as [Value[][], Value];
	return [items.map(([, kind, peer, ip, detail]) => [0, kind!, peer === null ? null : "pseudonym", ip!, detail!]), n];
}

test("Phase 3b acceptance: three fresh nodes with alligator-admin only", async (t) => {
	const missing = LANGS.filter((l) => !existsSync(PEERS[l]![0]));
	if (missing.length) return t.skip(`peers missing: ${missing.join(", ")} (build first, e.g. node interop/run.ts)`);
	const dir = mkdtempSync(join(tmpdir(), "alligator-abnahme-3b-"));
	const { cmd, ok } = makeIo(dir);
	const nodes: Array<{ lang: string; child: import("node:child_process").ChildProcess; addr: string; peer: string; local: string }> = [];
	t.after(async () => {
		for (const n of nodes) await stopNode(n.child);
		rmSync(dir, { recursive: true, force: true });
	});

	// Fresh root, admin identity, admin token; three fresh nodes
	const rootId = await ok("root", "init", "--classic");
	const me = await ok("node", "whoami", "--profile", "classic");
	await ok("token", "issue", me, "--prefix", "admin.", "--expires", "1d", "--out", "admin.token");
	for (const lang of LANGS) {
		await ok("node", "init", "--app-key", "abnahme", "--profile", "classic", "--listen", "/ip4/127.0.0.1/tcp/0", "--root", "root.root.id", "--dir", `knoten-${lang}`);
		const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}abnahme-${lang}-${randomBytes(6).toString("hex")}` : join(dir, `knoten-${lang}`, "node.sock");
		nodes.push({ lang, ...(await startNode(lang, join(dir, `knoten-${lang}`, "node.json"), local)), local });
	}
	const net = (n: (typeof nodes)[number], ...tokens: string[]) => ["--peer", n.peer, "--addr", n.addr, ...tokens.flatMap((f) => ["--token", f]), "--app-key", "abnahme", "--profile", "classic"];
	const localArgs = (n: (typeof nodes)[number]) => ["--node", `knoten-${n.lang}/node.json`, "--local", n.local];

	// 1. Issue a token, call allowed, revoke, then 403
	for (const n of nodes) {
		const r = await cmd("node", "call", "echo", "hi", ...net(n, "admin.token"));
		assert.equal(r.err, "Fehler: echo: 403", `${n.lang}: without right`);
	}
	await ok("token", "issue", me, "--right", "echo", "--expires", "1d", "--out", "echo.token");
	for (const n of nodes) assert.equal(await ok("node", "call", "echo", "hi", ...net(n, "admin.token", "echo.token")), '"hi"', `${n.lang}: allowed`);
	const revocationId = await ok("token", "revoke", "echo.token", "--out", "echo.rev");
	for (const n of nodes) await ok("node", "revocations", "put", "echo.rev", ...localArgs(n));
	for (const n of nodes) {
		const r = await cmd("node", "call", "echo", "hi", ...net(n, "admin.token", "echo.token"));
		assert.equal(r.err, "Fehler: echo: 403", `${n.lang}: after the revocation`);
	}

	// 2. Takeover protection: over the network with right_prefix("admin.") 403, reading works
	for (const n of nodes) {
		for (const argv of [["roots", "ls"], ["roots", "add", rootId], ["roots", "remove", rootId], ["config", "set", "mode=open"]]) {
			const r = await cmd("node", ...argv, ...net(n, "admin.token"));
			assert.match(r.err, /^Fehler: admin\.(roots\.\w+|config\.set): 403$/, `${n.lang}: ${argv.join(" ")}`);
		}
		await ok("node", "config", "get", ...net(n, "admin.token"));
		await ok("node", "groups", "ls", ...net(n, "admin.token"));
	}

	// 3. Every admin.* method the same in all three languages, invalid arguments 400
	const rev = new Uint8Array(readFileSync(join(dir, "echo.rev")));
	const stranger = parsePeerIdText(me).slice();
	stranger[stranger.length - 1]! ^= 1; // valid form, but unknown (or invalid: then 400 everywhere)
	const root = parseRootIdText(rootId);
	const cases: Array<[string, Value[], ((v: Value) => Value)?]> = [
		["admin.status", [], maskStatus],
		["admin.peers", [false], maskPeers],
		["admin.log", [0, false], maskLog],
		["admin.roots.ls", []],
		["admin.roots.add", [root]],
		["admin.roots.remove", [createRoot(new Uint8Array(32).fill(3), "classic").rootId]],
		["admin.roots.remove", [new Uint8Array(34).fill(0xed)]],
		["admin.groups.set", ["ops", ["echo"], ["kontakte."]]],
		["admin.groups.ls", []],
		["admin.groups.remove", ["gibt-es-nicht"]],
		["admin.tokens.ls", []],
		["admin.tokens.put", ["kein token"]],
		["admin.tokens.remove", [new Uint8Array(16)]],
		["admin.revocations.put", [rev]],
		["admin.revocations.put", [new Uint8Array([1, 2, 3])]],
		["admin.privacy.export", [stranger]],
		["admin.privacy.delete", [stranger]],
		["admin.config.set", [{ limits: { admissionS: 5 } }]],
		["admin.config.get", []],
	];
	// invalid arguments: one element too many or a wrong type
	const invalid: Array<[string, Value[]]> = Object.keys(ADMIN_DESCRIBE).map((m) => {
		const elems = ((ADMIN_DESCRIBE[m]!.args as { elems: Value[] }).elems ?? []) as Value[];
		return [m, elems.length === 0 ? [1] : [null]];
	});
	const results: Record<string, string[]> = {};
	for (const n of nodes) {
		const sc = await connectHello({ path: n.local }, { profile: "classic", appKey: "abnahme", seed: SEED, remote: parsePeerIdText(n.peer) }, { features: 0n, manifestHash: CLIENT.manifestHash, tokenRefs: [] });
		const c = serveRpc(sc, CLIENT, {});
		try {
			const lines: string[] = [];
			for (const [m, args, mask] of cases) lines.push(`${m} ${await outcome(c, m, args, mask)}`);
			for (const [m, args] of invalid) {
				const o = await outcome(c, m, args);
				assert.match(o, /^400 args\[0\]: (type|unknown)$/, `${n.lang} ${m}`);
				lines.push(`${m} invalid: ${o}`);
			}
			const d = (await describe(c)) as { [k: string]: Value };
			lines.push(`$describe ${toHex(encodeValue(Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith("admin.")))))}`);
			results[n.lang] = lines;
		} finally {
			closeRpc(c);
		}
	}
	const [first, ...rest] = LANGS;
	for (const l of rest) {
		const a = results[first!]!;
		const b = results[l]!;
		for (let i = 0; i < a.length; i++) assert.equal(b[i], a[i], `${l} differs from ${first}`);
	}
	// read: what the cases say (a few samples)
	const r = results[first!]!;
	if (process.env.ABNAHME_ZEILEN) console.log(r.join("\n")); // to look at the compared lines
	assert.ok(r.some((l) => l.startsWith("admin.roots.remove 404")));
	assert.ok(r.some((l) => l === "admin.roots.remove 400 not a valid root ID"));
	assert.ok(r.some((l) => l.startsWith("admin.groups.remove 404")));
	assert.ok(r.some((l) => l.startsWith("admin.tokens.put 400")));
	assert.ok(r.some((l) => l === `admin.revocations.put ok ${toHex(encodeValue(null))}`));
	assert.equal(r.filter((l) => l.includes(" invalid: 400 ")).length, Object.keys(ADMIN_DESCRIBE).length);
	t.diagnostic(`revocation ${revocationId.slice(0, 16)}…; ${r.length} lines the same in all three languages`);
});
