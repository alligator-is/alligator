import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call } from "./api.ts";
import { toHex } from "./bytes.ts";
import { othersMayRead } from "./config-load.ts";
import { LOCAL_PIPE_PREFIX } from "./local.ts";
import { closeRpc, describe, isCallError, serveRpc } from "./rpc.ts";
import { runNode } from "./run.ts";
import { connectHello } from "./transport.ts";

test("runNode: node.json with own methods, admin API and output checks", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-run-"));
	writeFileSync(join(dir, "node.seed"), toHex(new Uint8Array(32).fill(9)) + "\n");
	// local transport: no token needed (11.1); over TCP the node needs tokens for app methods
	const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}run-test-${randomBytes(6).toString("hex")}` : join(dir, "node.sock");
	const cfg = { v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0", "/ip4/127.0.0.1/tcp/0"], mdns: false, local };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	const errors: string[] = [];
	const n = await runNode(join(dir, "node.json"), {
		methods: [
			{ name: "echo", id: 8, describe: { desc: "returns the argument" }, handler: (c) => c.args[0]! },
			{ name: "count", id: 9, describe: { result: { t: "uint" } }, handler: () => "not a number" },
		],
		onHandlerError: (m, e) => errors.push(`${m}: ${(e as Error).message}`),
	});
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	assert.equal(n.addresses.length, 2, "every listen address");
	assert.deepEqual(n.discovery, []);
	assert.equal(n.local, local);
	const hs = { profile: "classic" as const, appKey: "test", seed: new Uint8Array(32).fill(3), remote: n.peerId };
	const [host, port] = n.addresses[1]!.split(":");
	const tcp = serveRpc(await connectHello({ host: host!, port: Number(port) }, hs, { features: 0n, tokenRefs: [] }), undefined, {});
	t.after(() => closeRpc(tcp));
	assert.ok(tcp.sc.remotePeerId, "handshake over TCP"); // app methods only with a token (closed mode, 8.10)
	const c = serveRpc(await connectHello({ path: local }, hs, { features: 0n, tokenRefs: [] }), undefined, {});
	t.after(() => closeRpc(c));
	assert.equal(await call(c, "echo", ["hi"]), "hi");
	const d = (await describe(c)) as { [k: string]: unknown };
	assert.ok("admin.status" in d && "echo" in d, "admin API next to the own methods");
	const code = await call(c, "count").then(
		() => 0,
		(e) => (isCallError(e) ? e.callCode : -1),
	);
	assert.equal(code, 500);
	assert.deepEqual(errors, ["count: result: type"]);
});

test("runNode: no description of a built-in method names a PLANUNG id (BA4)", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-run-"));
	writeFileSync(join(dir, "node.seed"), toHex(new Uint8Array(32).fill(8)) + "\n");
	const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}run-desc-${randomBytes(6).toString("hex")}` : join(dir, "node.sock");
	const cfg = { v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local, invite: { groups: ["g"] } };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg));
	const n = await runNode(join(dir, "node.json"), {});
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const hs = { profile: "classic" as const, appKey: "test", seed: new Uint8Array(32).fill(3), remote: n.peerId };
	const c = serveRpc(await connectHello({ path: local }, hs, { features: 0n, tokenRefs: [] }), undefined, {});
	t.after(() => closeRpc(c));
	const d = (await describe(c)) as { [k: string]: unknown };
	assert.ok("node.conn.hold" in d && "node.invite.renew" in d && "admin.invites.lost" in d, "hold and invitations");
	const descs: string[] = [];
	const walk = (v: unknown): void => {
		if (v instanceof Map) {
			for (const [k, x] of v) {
				if (k === "desc" && typeof x === "string") descs.push(x);
				else walk(x);
			}
		} else if (Array.isArray(v)) v.forEach(walk);
		else if (v && typeof v === "object") walk(new Map(Object.entries(v)));
	};
	walk(d);
	assert.ok(descs.length > 40, `${descs.length} descriptions`);
	assert.deepEqual(
		descs.filter((s) => /PLANUNG|\([A-Z]{2,3}[0-9]+/.test(s)),
		[],
	);
});

test("runNode: a second process with the same key says why it does not start (SPEC 11.1)", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-twice-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const write = (name: string, local: object) => {
		mkdirSync(join(dir, name));
		writeFileSync(join(dir, name, "node.seed"), "09".repeat(32) + "\n");
		const cfg = { v: 1, seed: "node.seed", appKey: "twice-js", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, ...local };
		writeFileSync(join(dir, name, "node.json"), JSON.stringify(cfg));
		return join(dir, name, "node.json");
	};
	const [a, b] = [write("a", {}), write("b", { local: false })];
	const first = await runNode(a);
	try {
		await assert.rejects(runNode(a), /Is this node already running\?/);
		const second = await runNode(b);
		await second.close();
		assert.equal(second.peer, first.peer);
	} finally {
		await first.close();
	}
});

test("othersMayRead: everyone always counts, the group only for a file of one's own", () => {
	const cases = [[0o600, true, false], [0o400, true, false], [0o640, true, true], [0o644, true, true], [0o604, true, true], [0o440, false, false], [0o444, false, true], [0o777, false, true], [0o620, true, false]] as const;
	for (const [mode, own, want] of cases) assert.equal(othersMayRead(0o100000 | mode, own), want, `${mode.toString(8)} ${own}`);
});

test("runNode: creates a missing seed file at the first start, and only then (SPEC 11.4)", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "alligator-run-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const seed = join(dir, "node.seed");
	const cfg = { v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false };
	const write = (c: object) => writeFileSync(join(dir, "node.json"), JSON.stringify(c));
	// any other error: nothing is created
	write({ ...cfg, access: "access.datalog" });
	await assert.rejects(runNode(join(dir, "node.json")), /access\.datalog not readable/);
	assert.equal(existsSync(seed), false);
	write(cfg);
	const first = await runNode(join(dir, "node.json"));
	await first.close();
	assert.equal(first.newKey, true);
	const text = readFileSync(seed, "utf8");
	assert.match(text, /^[0-9a-f]{64}\n$/);
	if (process.platform !== "win32") assert.equal(statSync(seed).mode & 0o777, 0o600);
	const second = await runNode(join(dir, "node.json"));
	await second.close();
	assert.equal(second.newKey, false);
	assert.deepEqual([first.seedReadable, second.seedReadable], [false, false]);
	assert.equal(second.peer, first.peer, "the same key after a restart");
	assert.equal(readFileSync(seed, "utf8"), text);
	// other users may read it: the node says so (Windows: the mode says nothing)
	const unix = process.platform !== "win32";
	for (const [mode, want] of [[0o644, unix], [0o640, unix], [0o600, false]] as const) {
		chmodSync(seed, mode);
		const n = await runNode(join(dir, "node.json"));
		await n.close();
		assert.equal(n.seedReadable, want, mode.toString(8));
	}
	// a broken seed file is an error and stays
	writeFileSync(seed, "too short");
	await assert.rejects(runNode(join(dir, "node.json")), /64 hex characters/);
	assert.equal(readFileSync(seed, "utf8"), "too short");
});
