// Port forwarding (SPEC 12.6, PLANUNG PW): a program reaches a TCP target behind a node over a
// duplex call; with it the right, its end while the connection runs, and the limits.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAccess, createTokenStore, tokenRefsOf } from "./access.ts";
import { auditEntries, createAuditLog } from "./audit.ts";
import { addToken, createAuthorizer, revoke, type TokenBundle } from "./authorizer.ts";
import { fromHex } from "./bytes.ts";
import { FORWARD_OPEN, forwardMethods, forwardTo, forwardTarget, type ForwardLimits } from "./forward.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createRoot, inspectToken, issueTokenCode, rootIdText } from "./roots.ts";
import { closeRpc, createService, isCallError, openCalls, openStreamName, serveRpc, streamCancel, streamRecv, streamSend, type RpcConn } from "./rpc.ts";
import { runNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const client = createIdentity(seed(1), "classic").peerId;
const server = createIdentity(seed(2), "classic").peerId;
const root = createRoot(seed(7), "classic");
const RIGHT = 'right("node.forward.open");';
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const codeOf = (e: unknown) => (isCallError(e) ? [e.callCode, e.callMessage] : e);
const failed = (p: Promise<unknown>) => p.then(() => "no error", codeOf);
const listen = async (s: Server) => (s.listen(0, "127.0.0.1"), await once(s, "listening"), (s.address() as AddressInfo).port);

async function until(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
	for (const end = Date.now() + ms; !cond(); ) {
		assert.ok(Date.now() < end, `not in time: ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

/** A TCP target; `on` gets each connection. */
async function target(t: T, on: (s: Socket) => void): Promise<{ at: string; open: Set<Socket> }> {
	const open = new Set<Socket>();
	const s = createServer({ allowHalfOpen: true }, (c) => {
		open.add(c.on("error", () => {}).on("close", () => open.delete(c)));
		on(c);
	});
	const port = await listen(s);
	t.after(() => {
		for (const c of open) c.destroy();
		s.close();
	});
	return { at: `127.0.0.1:${port}`, open };
}

const token = async (code: string): Promise<TokenBundle> => issueTokenCode(root, `holder(hex:${hex(client)}); ${code}`);

/** A node with these targets, and a connection of the client with a token of this content. */
async function setup(t: T, targets: { [name: string]: string }, code = RIGHT, limits: Partial<ForwardLimits> = {}) {
	const authorizer = await createAuthorizer({ profile: "classic", node: server, roots: [root.rootId], limits: { timeMs: 1000 } });
	const audit = createAuditLog({ access: true });
	const conns: RpcConn[] = [];
	const node = serveNode(createService(forwardMethods(targets, limits)), {
		accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 },
		rpc: { access: createAccess(authorizer, { store: createTokenStore(undefined) }), audit },
		onConn: (c) => conns.push(c),
	});
	const port = await listen(node);
	const tok = await token(code);
	const cfg: HandshakeConfig = { profile: "classic", appKey: "test", seed: seed(1), remote: server };
	const conn = serveRpc(await connectHello({ host: "127.0.0.1", port }, cfg, { features: 0n, tokenRefs: tokenRefsOf([tok]) }), undefined, { tokens: [tok] });
	t.after(() => {
		closeRpc(conn);
		for (const c of conns) closeRpc(c);
		node.close();
	});
	return { conn, conns, authorizer, audit, tok };
}

/** A listener of the caller; each connection goes to the target `name`. */
async function listener(t: T, conn: RpcConn, name: string): Promise<{ port: number; ends: unknown[] }> {
	const ends: unknown[] = [];
	const s = createServer({ allowHalfOpen: true }, (c) => void forwardTo(conn, name, c).then(() => ends.push("done"), (e) => ends.push(codeOf(e))));
	const port = await listen(s);
	t.after(() => void s.close());
	return { port, ends };
}

test("bytes both ways, with the end of each direction (12.6)", async (t) => {
	// the target answers only once the caller has ended its direction
	const sum = await target(t, (s) => {
		const h = createHash("sha256");
		s.on("data", (b) => h.update(b)).on("end", () => s.end(h.digest("hex")));
	});
	const source = await target(t, (s) => void s.resume().end(Buffer.alloc(3_000_000, 5)));
	const { conn, conns, audit } = await setup(t, { sum: sum.at, source: source.at });
	const l = await listener(t, conn, "sum");
	const big = Buffer.from(Array.from({ length: 2_000_000 }, (_, i) => (i * 7) & 255));
	const ask = async (b: Buffer) => {
		const s = connect({ port: l.port, host: "127.0.0.1", allowHalfOpen: true });
		s.end(b);
		return Buffer.concat(await s.toArray()).toString();
	};
	// several at once over one Alligator connection, one of them without a byte
	const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
	assert.deepEqual(await Promise.all([ask(big), ask(Buffer.from("short")), ask(Buffer.alloc(0))]), [sha(big), sha(Buffer.from("short")), sha(Buffer.alloc(0))]);
	const from = await listener(t, conn, "source");
	const got = Buffer.concat(await connect({ port: from.port, host: "127.0.0.1" }).toArray());
	assert.ok(got.equals(Buffer.alloc(3_000_000, 5)));
	await until("all ended", () => l.ends.length + from.ends.length === 4);
	assert.deepEqual([...l.ends, ...from.ends], ["done", "done", "done", "done"]);
	await until("nothing left open", () => openCalls(conn) === 0 && openCalls(conns[0]!) === 0 && sum.open.size + source.open.size === 0);
	// with log.access each forwarding is an entry, without the name of the target (9.3, PW8)
	assert.deepEqual(auditEntries(audit).filter((e) => e.kind === "call").map((e) => e.detail), Array(4).fill(FORWARD_OPEN));
});

test("refused: wrong name, arguments, right, items and a target that is not there", async (t) => {
	const echo = await target(t, (s) => void s.pipe(s));
	// nobody listens at port 1; a port that was free a moment ago may belong to another test by now
	const { conn } = await setup(t, { ssh: echo.at, web: echo.at, gone: "127.0.0.1:1" }, `${RIGHT} check if method("${FORWARD_OPEN}"), arg(0, $n), {"ssh", "gone", "other"}.contains($n);`, { open: 2 });
	const end = async (args: Parameters<typeof openStreamName>[2], first?: Parameters<typeof streamSend>[1]) => {
		const s = await openStreamName(conn, FORWARD_OPEN, args);
		if (first !== undefined) await streamSend(s, first);
		return failed(streamRecv(s));
	};
	assert.deepEqual(await end(["other"]), [404, "no such target"]);
	assert.deepEqual(await end(["web"]), [403, undefined], "the token names other targets");
	assert.deepEqual(await end(["ssh", "x"]), [400, "args[1]: unknown"]);
	assert.deepEqual(await end(["ssh"], "text"), [400, "input: type"]);
	assert.deepEqual(await end(["gone"]), [503, "target not reachable"]);
	// two at once for each target; a free place is given again
	const a = await openStreamName(conn, FORWARD_OPEN, ["ssh"]);
	const b = await openStreamName(conn, FORWARD_OPEN, ["ssh"]);
	for (const s of [a, b]) {
		await streamSend(s, new Uint8Array([1]));
		assert.deepEqual(await streamRecv(s), { done: false, value: new Uint8Array([1]) });
	}
	assert.deepEqual(await end(["ssh"]), [429, "forwarded connections"]);
	streamCancel(a);
	await until("the cancelled one is closed", () => echo.open.size === 1);
	const c = await openStreamName(conn, FORWARD_OPEN, ["ssh"]);
	await streamSend(c, new Uint8Array([2]));
	assert.deepEqual(await streamRecv(c), { done: false, value: new Uint8Array([2]) });
	// the end of the Alligator connection closes what is open at the target
	closeRpc(conn);
	await until("all closed", () => echo.open.size === 0);
});

test("a broken connection is no normal end, on both sides", async (t) => {
	const at = await target(t, (s) => void s.once("data", (b) => s.write(b)));
	const { conn } = await setup(t, { ssh: at.at });
	const l = await listener(t, conn, "ssh");
	const open = async () => {
		const n = at.open.size;
		const s = connect({ port: l.port, host: "127.0.0.1" });
		s.write("hi");
		assert.equal(String((await once(s, "data"))[0]), "hi");
		assert.equal(at.open.size, n + 1);
		return s;
	};
	const a = await open();
	const err = once(a, "error");
	for (const s of at.open) s.resetAndDestroy();
	assert.equal(((await err) as NodeJS.ErrnoException[])[0]!.code, "ECONNRESET");
	assert.deepEqual(l.ends, [[503, "target connection lost"]]);
	const b = await open();
	const lost = once([...at.open][0]!, "error");
	b.resetAndDestroy();
	assert.equal(((await lost) as NodeJS.ErrnoException[])[0]!.code, "ECONNRESET");
	assert.deepEqual(l.ends[1], [499, "connection of the program lost"]);
});

test("a running forwarding ends with the right (PW4)", async (t) => {
	const echo = await target(t, (s) => void s.pipe(s));
	const run = async (code: string, limits: Partial<ForwardLimits>) => {
		const x = await setup(t, { ssh: echo.at }, `${RIGHT} ${code}`, limits);
		const s = await openStreamName(x.conn, FORWARD_OPEN, ["ssh"]);
		const say = async () => {
			await streamSend(s, new Uint8Array([1]));
			assert.deepEqual(await streamRecv(s), { done: false, value: new Uint8Array([1]) });
		};
		await say();
		return { ...x, s, say, denied: () => auditEntries(x.audit).filter((e) => e.kind === "forbidden").map((e) => e.detail) };
	};
	// revoked: noticed at the next look, long before the node asks by itself
	const a = await run("", { lookMs: 20, askMs: 3_600_000 });
	await new Promise((r) => setTimeout(r, 100));
	await a.say();
	const info = await inspectToken(a.tok.token, root.rootId);
	revoke(a.authorizer, [info.blocks[0]!.revocationId]);
	assert.deepEqual(await failed(streamRecv(a.s)), [403, undefined]);
	assert.deepEqual(a.denied(), [FORWARD_OPEN]);
	// the same with a second token whose check never comes to an end (RE8)
	const v = JSON.parse(readFileSync(new URL("../../spec/vectors/authorizer.json", import.meta.url), "utf8")) as { tokens: { slow: { token: string } } };
	const u = await run("", { lookMs: 20, askMs: 3_600_000 });
	assert.equal(addToken(u.authorizer, client, { token: fromHex(v.tokens.slow.token) }), "ok");
	revoke(u.authorizer, [(await inspectToken(u.tok.token, root.rootId)).blocks[0]!.revocationId]);
	assert.deepEqual(await failed(streamRecv(u.s)), [403, undefined]);
	assert.deepEqual(auditEntries(u.audit).filter((e) => e.kind === "busy").map((e) => e.detail), [FORWARD_OPEN]);
	// expired: found by asking again; a token with `arg` is never cached (8.5)
	const soon = new Date(Date.now() + 2000).toISOString().replace(/\.\d+Z$/, "Z");
	const b = await run(`check if method("${FORWARD_OPEN}"), arg(0, "ssh"); check if time($t), $t < ${soon};`, { lookMs: 20, askMs: 50 });
	assert.deepEqual(await failed(streamRecv(b.s)), [403, undefined]);
	assert.ok(Date.now() >= Date.parse(soon), "not before its end");
	await until("the target is closed", () => echo.open.size === 0);
});

test("half open and silent: it ends (9.2)", async (t) => {
	const mute = await target(t, (s) => void s.resume());
	const { conn } = await setup(t, { ssh: mute.at }, RIGHT, { lookMs: 20, halfMs: 100 });
	const open = await openStreamName(conn, FORWARD_OPEN, ["ssh"]);
	const half = await openStreamName(conn, FORWARD_OPEN, ["ssh"]);
	await streamSend(half, new Uint8Array(0));
	assert.deepEqual(await failed(streamRecv(half)), [504, "half open"]);
	assert.equal(openCalls(conn), 1, "the other is left");
	streamCancel(open);
});

test("node.json: without `forward` there is no method, with it the target is reached", async (t) => {
	const echo = await target(t, (s) => void s.pipe(s));
	const start = async (extra: object) => {
		const dir = mkdtempSync(join(tmpdir(), "alligator-forward-"));
		writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
		writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...extra }));
		const n = await runNode(join(dir, "node.json"));
		const tok = await token(RIGHT);
		const [host, port] = n.addresses[0]!.split(":");
		const conn = serveRpc(await connectHello({ host: host!, port: Number(port) }, { profile: "classic", appKey: "test", seed: seed(1), remote: n.peerId }, { features: 0n, tokenRefs: tokenRefsOf([tok]) }), undefined, { tokens: [tok] });
		t.after(async () => {
			closeRpc(conn);
			await n.close();
			rmSync(dir, { recursive: true, force: true });
		});
		return conn;
	};
	const none = await start({});
	await assert.rejects(openStreamName(none, FORWARD_OPEN, ["ssh"]));
	const conn = await start({ forward: { ssh: echo.at } });
	const l = await listener(t, conn, "ssh");
	const s = connect({ port: l.port, host: "127.0.0.1" });
	s.end("over a node");
	assert.equal(Buffer.concat(await s.toArray()).toString(), "over a node");
});

test("targets with IPv6 lose their brackets", () => {
	assert.deepEqual([forwardTarget("[::1]:80"), forwardTarget("db.example.org:5432")], [{ host: "::1", port: 80 }, { host: "db.example.org", port: 5432 }]);
});
