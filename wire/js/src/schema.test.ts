import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { adminMethods, adminWriteMethods, ADMIN_DESCRIBE, createAdmin } from "./admin.ts";
import { fromHex } from "./bytes.ts";
import { decodeValue, type Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { serveNode } from "./limits.ts";
import { LOCAL_PIPE_PREFIX, serveLocal } from "./local.ts";
import { nodeFromConfig } from "./node.ts";
import { closeRpc, createService, describe, invokeName, isCallError, sameValue, serveRpc, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { checkSchema, schemaMessage } from "./schema.ts";
import { connectHello, type Address } from "./transport.ts";

type Case = { name: string; schema: Value; value: string; error: null | { path: Array<string | number>; reason: string; message: string } };
const v = JSON.parse(readFileSync(new URL("../../vectors/schema.json", import.meta.url), "utf8")) as { cases: Case[]; admin: { [name: string]: Value } };

test("Vektoren: erster Verstoß mit Pfad, Grund und Meldung", () => {
	for (const c of v.cases) {
		const e = checkSchema(c.schema, decodeValue(fromHex(c.value)));
		assert.deepEqual(e ? { path: e.path, reason: e.reason, message: schemaMessage(e) } : null, c.error, c.name);
	}
});

test("Vektoren: Beschreibungen der Admin-API", () => {
	assert.deepEqual(Object.keys(ADMIN_DESCRIBE).sort(), Object.keys(v.admin).sort());
	for (const [name, d] of Object.entries(v.admin)) assert.ok(sameValue(ADMIN_DESCRIBE[name]!, d), name);
});

const seed = (b: number) => new Uint8Array(32).fill(b);

test("Knoten prüft Argumente nach der Berechtigung; $describe liefert die Schemas", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-schema-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	// offener Modus: ohne Token kommt über das Netz 403 statt Schließen
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", mode: "open" }));
	const n = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	const admin = createAdmin({ peerId: n.identity.peerId, profile: "classic", level: 0, audit: n.rpc.audit });
	const sum: ServiceMethod & { describe: { [key: string]: Value } } = { name: "sum", id: 8, describe: { args: { t: "tuple", elems: [{ t: "uint" }, { t: "uint", opt: true }] } }, handler: (c) => (c.args[0] as number) + ((c.args[1] as number | undefined) ?? 0) };
	const service = createService([sum, ...adminMethods(admin), ...adminWriteMethods(n)]);
	const cfg = { accept: { handshake: n.handshake, failureDelayMs: 0 }, rpc: n.rpc, limits: n.limits };
	const tcp = serveNode(service, cfg);
	await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
	const path = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}test-${randomBytes(8).toString("hex")}` : join(dir, "node.sock");
	const local = await serveLocal(service, cfg, path);
	const conns: RpcConn[] = [];
	t.after(() => {
		for (const c of conns) closeRpc(c);
		tcp.close();
		local.close();
	});
	const dial = async (a: Address) => {
		const sc = await connectHello(a, { profile: "classic", appKey: "test", seed: seed(5), remote: n.identity.peerId }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
		const c = serveRpc(sc, service, {});
		conns.push(c);
		return c;
	};
	const fail = (c: RpcConn, m: string, args: Value[]) =>
		invokeName(c, m, args).then(
			() => "ok",
			(e) => (isCallError(e) ? `${e.callCode} ${e.callMessage ?? ""}`.trim() : String(e)),
		);
	// Über das Netz ohne Token: 403, auch mit falschen Argumenten (kein Ausspähen der Schemas)
	const remote = await dial({ host: "127.0.0.1", port: (tcp.address() as AddressInfo).port });
	assert.equal(await fail(remote, "admin.roots.remove", ["x"]), "403");
	// Lokal: alles erlaubt, die Argumente werden geprüft
	const c = await dial({ path });
	assert.equal(await fail(c, "admin.roots.remove", ["x"]), "400 args[0]: type");
	assert.equal(await fail(c, "admin.roots.remove", []), "400 args[0]: missing");
	assert.equal(await fail(c, "admin.config.set", [{ seed: "x" }]), "400 args[0].seed: unknown");
	assert.equal(await fail(c, "admin.status", [1]), "400 args[0]: unknown");
	assert.equal(await fail(c, "sum", [1, -2]), "400 args[1]: type");
	assert.equal(await invokeName(c, "sum", [1, 2]), 3);
	assert.equal(await invokeName(c, "sum", [4]), 4);
	const d = (await describe(c)) as { [name: string]: Value };
	assert.ok(sameValue(d["admin.config.set"]!, ADMIN_DESCRIBE["admin.config.set"]!));
	assert.ok(sameValue(d["sum"]!, sum.describe));
	assert.equal(Object.keys(d).filter((k) => k.startsWith("admin.")).length, 15);
});
