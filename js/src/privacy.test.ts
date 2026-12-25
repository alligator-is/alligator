import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import { adminMethods, adminWriteMethods, createAdmin, trackConn } from "./admin.ts";
import { auditPseudonym } from "./audit.ts";
import { tokenRef, type TokenBundle } from "./authorizer.ts";
import { tokenRevocationIds } from "./biscuit.ts";
import { toHex } from "./bytes.ts";
import { encodeValue, type Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { nodeFromConfig } from "./node.ts";
import { adminPrivacyMethods, PRIVACY_EXPORT_BYTES } from "./privacy.ts";
import { createRoot, inspectToken, issueToken, rootIdText, signRevocation } from "./roots.ts";
import { closeRpc, createService, invokeName, isCallError, serveRpc, type RpcConn } from "./rpc.ts";
import { openStreamName, streamRecv, streamResult } from "./stream.ts";
import { connectHello } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);
const peerOf = (s: number) => createIdentity(seed(s), "classic").peerId;
const DAY = 86_400_000;

test("tokenRevocationIds matches the revocation IDs of the library", async () => {
	const t = await issueToken(root, { holder: peerOf(5), rights: ["echo"], expires: EXP });
	const info = await inspectToken(t.token, root.rootId);
	assert.deepEqual(tokenRevocationIds(t.token).map(toHex), info.blocks.map((b) => toHex(b.revocationId)));
});

test("admin.privacy.export and .delete (13.4)", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-privacy-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 } }));
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const service = createService([
		{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null },
		{ name: "contacts.put", id: 9, handler: () => null },
		...adminMethods(admin),
		...adminWriteMethods(n),
		...adminPrivacyMethods(n, admin),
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
	t.after(() => {
		for (const c of conns) closeRpc(c);
		server.close();
	});
	const port = (server.address() as AddressInfo).port;
	const dial = async (s: number, tokens: TokenBundle[]) => {
		const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: seed(s), remote: n.identity.peerId }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: tokenRefsOf(tokens) });
		const c = serveRpc(sc, service, { tokens });
		conns.push(c);
		return c;
	};
	const code = (c: RpcConn, m: string, args: Value[]) =>
		invokeName(c, m, args).then(
			() => 0,
			(e) => (isCallError(e) ? e.callCode : -1),
		);

	// Peer 5 with two tokens; a forbidden call creates an entry in the audit log
	const tx = await issueToken(root, { holder: peerOf(5), rights: ["echo"], expires: EXP });
	const ty = await issueToken(root, { holder: peerOf(5), rights: ["lb.addrs"], expires: EXP });
	const x = await dial(5, [tx, ty]);
	assert.equal(await code(x, "echo", ["hi"]), 0);
	assert.equal(await code(x, "contacts.put", []), 403);
	const adm = await dial(4, [await issueToken(root, { holder: peerOf(4), prefixes: ["admin."], expires: EXP })]);

	// Access
	const e = (await invokeName(adm, "admin.privacy.export", [peerOf(5)])) as { [k: string]: Value };
	assert.deepEqual(Object.keys(e).sort(), ["attempts", "config", "connections", "devices", "from", "invites", "keys", "log", "log-total", "peer-id", "records", "renewals", "reports", "revocations", "tokens"]);
	const refs = [tx, ty].map((b) => toHex(tokenRef(b.token))).sort();
	assert.deepEqual((e.tokens as Value[][]).map((b) => toHex(tokenRef(b[0] as Uint8Array))), refs);
	const log = e.log as Value[][];
	const pseudonym = toHex(auditPseudonym(n.rpc.audit!.keys.at(-1)!.key, peerOf(5)));
	assert.ok(log.length >= 1);
	assert.ok(log.every((x) => toHex(x[2] as Uint8Array) === pseudonym));
	assert.ok(log.some((x) => x[1] === "forbidden" && x[4] === "contacts.put"));
	assert.equal((e.connections as Value[]).length, 1);
	assert.deepEqual(e.keys, []);
	const before = readdirSync(join(dir, "tokens")).length; // with the admin's token
	// an unknown peer ID: empty
	const other = (await invokeName(adm, "admin.privacy.export", [peerOf(6)])) as { [k: string]: Value };
	assert.deepEqual([other.tokens, other.log, other.connections], [[], [], []]);
	assert.equal(await code(adm, "admin.privacy.export", [new Uint8Array(34)]), 400);

	// more entries than fit into one answer, also under an older log-key (PLANUNG LF4, LF16)
	assert.equal(e["log-total"], log.length);
	const a = n.rpc.audit!;
	const old = Date.now() - 40 * DAY;
	a.periods.keepMs = 100 * DAY;
	a.keys.unshift({ start: old, key: seed(77) });
	const value = (i: number) => encodeValue([old + i, "forbidden", auditPseudonym(seed(77), peerOf(5)), null, "contacts.put"]);
	writeFileSync(join(dir, "audit", new Date(old).toISOString().slice(0, 10)), Buffer.concat(Array.from({ length: 3000 }, (_, i) => value(i))));
	const big = (await invokeName(adm, "admin.privacy.export", [peerOf(5)])) as { [k: string]: Value };
	const all = 3000 + log.length;
	assert.equal(big["log-total"], all);
	const shown = big.log as Value[][];
	assert.ok(shown.length > 900 && shown.length < all, `${shown.length}`);
	assert.deepEqual(shown.at(-1), log.at(-1), "the latest ones");
	assert.ok(encodeValue(big).length <= PRIVACY_EXPORT_BYTES);
	const s = await openStreamName(adm, "admin.privacy.log", [peerOf(5)]);
	const items: Value[][] = [];
	for (let r = await streamRecv(s); !r.done; r = await streamRecv(s)) items.push(r.value as Value[]);
	assert.equal(await streamResult(s), all);
	assert.deepEqual([items.length, items[0]![0], items.at(-1)], [all, old, log.at(-1)]);
	assert.deepEqual(shown, items.slice(-shown.length));

	// revoke ty, then delete
	const id = (await inspectToken(ty.token, root.rootId)).blocks[0]!.revocationId;
	await invokeName(adm, "admin.revocations.put", [signRevocation(root, 1, id, 0)]);
	const d = (await invokeName(adm, "admin.privacy.delete", [peerOf(5)])) as { [k: string]: { [k: string]: Value } };
	const last = Math.max(...log.map((x) => x[0] as number));
	assert.deepEqual({ ...d.deleted }, { tokens: 2, keys: 0, invites: 0, records: 0, attempts: 0 });
	assert.equal(d.retained!.revocations, 1);
	assert.equal(d.retained!.connections, 1);
	assert.ok((d.retained!.log as number) >= log.length);
	assert.ok((d.retained!["log-until"] as number) >= last + 100 * DAY);
	assert.equal(readdirSync(join(dir, "tokens")).length, before - 2);
	// The connection stays, but without tokens
	assert.equal(await code(x, "echo", ["hi"]), 403);
	const after = (await invokeName(adm, "admin.privacy.export", [peerOf(5)])) as { [k: string]: Value };
	assert.deepEqual(after.tokens, []);
	assert.ok((after.log as Value[]).length >= log.length);
	// Deleting is repeatable
	const again = (await invokeName(adm, "admin.privacy.delete", [peerOf(5)])) as { [k: string]: { [k: string]: Value } };
	assert.deepEqual({ ...again.deleted }, { tokens: 0, keys: 0, invites: 0, records: 0, attempts: 0 });
});
