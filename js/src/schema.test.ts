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
import { KIND } from "./manifest.ts";
import { closeRpc, createService, describe, invokeName, isCallError, openStreamName, sameValue, serveRpc, streamCloseSend, streamResult, streamSend, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { checkSchema, describeFault, schemaFault, schemaMessage, schemaPathText } from "./schema.ts";
import { connectHello, type Address } from "./transport.ts";

type Case = { name: string; schema: Value; value: string; error: null | { path: Array<string | number>; reason: string; message: string } };
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/schema.json", import.meta.url), "utf8")) as {
	cases: Case[];
	admin: { [name: string]: Value };
	wellformed: Array<{ name: string; schema: Value; fault: string | null }>;
	describes: Array<{ name: string; describe: Value; fault: string | null }>;
};

test("vectors: first violation with path, reason and message", () => {
	for (const c of v.cases) {
		const e = checkSchema(c.schema, decodeValue(fromHex(c.value)));
		assert.deepEqual(e ? { path: e.path, reason: e.reason, message: schemaMessage(e) } : null, c.error, c.name);
	}
});

test("vectors: descriptions of the admin API", () => {
	assert.deepEqual(Object.keys(ADMIN_DESCRIBE).sort(), Object.keys(v.admin).sort());
	for (const [name, d] of Object.entries(v.admin)) assert.ok(sameValue(ADMIN_DESCRIBE[name]!, d), name);
});

test("vectors: errors in the schema itself and in descriptions (7.2)", () => {
	for (const w of v.wellformed) {
		const f = schemaFault(w.schema);
		assert.equal(f ? `${schemaPathText("schema", f.path)}: ${f.reason}` : null, w.fault, w.name);
	}
	for (const d of v.describes) assert.equal(describeFault(d.describe) ?? null, d.fault, d.name);
	for (const [name, d] of Object.entries(v.admin)) assert.equal(describeFault(d), undefined, name);
});

test("service with broken schema cannot be created (7.2)", () => {
	assert.throws(() => createService([{ name: "x", id: 8, describe: { desc: { de: 1 } }, handler: () => null }]), /method x: schema desc\.de: value/);
	assert.throws(() => createService([{ name: "x", id: 8, describe: { args: { t: "tuple", elems: [{ t: "number" }] } }, handler: () => null }]), /method x: schema args\.elems\[0\]\.t: t/);
	assert.throws(() => createService([{ name: "x", id: 8, describe: { args: { t: "array" } }, handler: () => null }]), /args\.t: t/);
});

const seed = (b: number) => new Uint8Array(32).fill(b);

test("node checks arguments after authorization; $describe returns the schemas", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-schema-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	// open mode: without token the network gives 403 instead of closing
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
	// Over the network without token: 403, even with wrong arguments (no probing of the schemas)
	const remote = await dial({ host: "127.0.0.1", port: (tcp.address() as AddressInfo).port });
	assert.equal(await fail(remote, "admin.roots.remove", ["x"]), "403");
	// Local: everything allowed, the arguments are checked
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
	assert.equal(Object.keys(d).filter((k) => k.startsWith("admin.")).length, 17);
});

test("items of the input stream against input (7.2): first violation ends with 400", async (t) => {
	const id = { profile: "classic" as const, appKey: "test", seed: seed(2) };
	let seen = 0;
	const total: ServiceMethod = {
		name: "total",
		id: 8,
		kind: KIND.input,
		describe: { args: { t: "tuple", elems: [] }, input: { t: "struct", fields: { n: { t: "uint" } } } },
		stream: async (_c, input) => {
			let sum = 0;
			for await (const x of input) {
				if (typeof (x as { n: unknown }).n !== "number") seen++;
				sum += (x as { n: number }).n;
			}
			return sum;
		},
	};
	const service = createService([total]);
	const tcp = serveNode(service, { accept: { handshake: id, failureDelayMs: 0 }, rpc: {} });
	await new Promise<void>((r) => tcp.listen(0, "127.0.0.1", r));
	const server = (await import("./identity.ts")).createIdentity(seed(2), "classic").peerId;
	const sc = await connectHello({ host: "127.0.0.1", port: (tcp.address() as AddressInfo).port }, { profile: "classic", appKey: "test", seed: seed(5), remote: server }, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	const c = serveRpc(sc, service, {});
	t.after(() => {
		closeRpc(c);
		tcp.close();
	});
	const ok = await openStreamName(c, "total");
	await streamSend(ok, { n: 1 });
	await streamSend(ok, { n: 2 });
	streamCloseSend(ok);
	assert.equal(await streamResult(ok), 3);
	const bad = await openStreamName(c, "total");
	await streamSend(bad, { n: 1 });
	await streamSend(bad, { n: "two" });
	const err = await streamResult(bad).then(
		() => "ok",
		(e) => (isCallError(e) ? `${e.callCode} ${e.callMessage}` : String(e)),
	);
	assert.equal(err, "400 input.n: type");
	assert.equal(seen, 0, "the wrong item does not reach the handler");
});

test("a check ends after a million steps, also with a foreign schema (IN9, IN14)", () => {
	const forms = (n: number) => ({ t: "union", elems: [...Array.from({ length: n - 1 }, () => ({ t: "null" })), { t: "int" }] });
	const ones = (n: number) => new Array<Value>(n).fill(1);
	// 1 for the array, then for each element 1 and 1000 forms: exactly a million
	const schema = { t: "array", items: forms(1000) };
	assert.equal(checkSchema(schema, ones(999)), undefined);
	assert.deepEqual(checkSchema(schema, ones(1000)), { path: [999], reason: "work" });
	const map = (n: number, v: (i: number) => Value) => new Map(Array.from({ length: n }, (_, i): [string, Value] => [`k${i}`, v(i)]));
	const start = process.cpuUsage(); // not the clock: other tests run at the same time
	const texts = Array.from({ length: 20_000 }, (_, i) => i + 10);
	const wide = { t: "union", elems: Array.from({ length: 7000 }, () => ({ t: "struct", fields: {} })) };
	const fields = { t: "struct", fields: map(5000, () => ({ t: "int", opt: true })) };
	const optional = { t: "tuple", elems: Array.from({ length: 5000 }, () => ({ t: "int", opt: true })) };
	const big = { t: "union", elems: Array.from({ length: 5000 }, () => ({ t: "enum", enum: [1] })) };
	const keys = map(20_000, () => 1).set("t", "int");
	assert.equal(checkSchema({ t: "array", items: { t: "enum", enum: texts } }, new Array<Value>(20_000).fill(20_009)), undefined);
	assert.equal(checkSchema({ t: "array", items: { t: "enum", enum: texts } }, ones(20_000))?.reason, "enum");
	assert.equal(checkSchema(wide, map(10_000, () => 1))?.reason, "work");
	assert.equal(checkSchema({ t: "array", items: fields }, Array.from({ length: 5000 }, () => new Map()))?.reason, "work");
	assert.equal(checkSchema({ t: "array", items: optional }, Array.from({ length: 5000 }, () => []))?.reason, "work");
	assert.equal(checkSchema(big, new Uint8Array(60_000))?.reason, "work");
	assert.equal(checkSchema({ t: "array", items: keys }, ones(5000))?.reason, "work");
	const ms = process.cpuUsage(start).user / 1000;
	assert.ok(ms < 10_000, `${ms} ms`);
	for (const k of ["toString", "constructor", "__proto__"]) assert.deepEqual(checkSchema({ t: "struct", fields: {} }, new Map([[k, 1]])), { path: [k], reason: "unknown" }, k);
	assert.deepEqual(checkSchema({ t: "struct", fields: { toString: { t: "int" } } }, {}), { path: ["toString"], reason: "missing" });
});
