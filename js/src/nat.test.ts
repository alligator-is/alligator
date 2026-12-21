// Reachability help (step 4b.1, PLANUNG N1–N5): node.nat.observed and node.nat.dialback for
// every admitted peer without a right, only the own IP, once per minute.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import type { TokenBundle } from "./authorizer.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { socketMultiaddr } from "./nat.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, createService, invokeName, isCallError, serveRpc, type RpcConn } from "./rpc.ts";
import { runNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);

async function node(t: T, json: Record<string, unknown>) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-nat-"));
	writeFileSync(join(dir, "node.seed"), "02".repeat(32) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, roots: [rootIdText(root.rootId)], limits: { datalogTimeMs: 1000 }, ...json }));
	const n = await runNode(join(dir, "node.json"), { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }] });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return n;
}

async function dial(t: T, n: Awaited<ReturnType<typeof node>>, client: number, rights: string[]): Promise<RpcConn> {
	const tokens: TokenBundle[] = rights.length ? [(await issueToken(root, { holder: createIdentity(seed(client), "classic").peerId, rights, expires: EXP })) as TokenBundle] : [];
	const [host, port] = n.addresses[0]!.split(":");
	const sc = await connectHello({ host: host!, port: Number(port) }, { profile: "classic", appKey: "test", seed: seed(client), remote: n.peerId }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	const c = serveRpc(sc, undefined, { tokens });
	t.after(() => closeRpc(c));
	return c;
}

const code = (p: Promise<unknown>) =>
	p.then(
		() => 0,
		(e) => (isCallError(e) ? e.callCode : -1),
	);

/** A plain node with the identity of seed `client` that accepts handshakes (the target of a dialback). */
async function listener(t: T, client: number): Promise<number> {
	const server = serveNode(createService([]), { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(client) }, failureDelayMs: 0 } });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	return (server.address() as AddressInfo).port;
}

test("node.nat.observed and node.nat.dialback without a right", async (t) => {
	const n = await node(t, {});
	// admitted, but without a right for any application method
	const c = await dial(t, n, 3, ["admin.status"]);
	assert.equal(await code(invokeName(c, "echo", ["x"])), 403);

	const v = await invokeName(c, "node.nat.observed", []);
	assert.ok(v instanceof Uint8Array);
	assert.match(multiaddrText(v), /^\/ip4\/127\.0\.0\.1\/tcp\/\d+$/);
	assert.equal(await code(invokeName(c, "node.nat.observed", [null])), 400);

	// checks before dialing: they use up nothing
	assert.equal(await code(invokeName(c, "node.nat.dialback", [])), 400);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [parseMultiaddr("/dns/localhost/tcp/1")])), 400);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [parseMultiaddr("/ip4/10.1.2.3/tcp/1")])), 403);

	const port = await listener(t, 3);
	const target = parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`);
	assert.equal(await invokeName(c, "node.nat.dialback", [target]), true);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [target])), 429, "once per minute and caller");
	// another caller: there listens the identity of 3, not of 4 → false
	const c4 = await dial(t, n, 4, ["admin.status"]);
	assert.equal(await invokeName(c4, "node.nat.dialback", [target]), false);
});

test("nat false removes the methods", async (t) => {
	const n = await node(t, { nat: false });
	const c = await dial(t, n, 3, ["admin.status"]);
	assert.equal(await code(invokeName(c, "node.nat.observed", [])), 404);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [])), 404);
});

test("socketMultiaddr maps IPv4 in IPv6", () => {
	assert.equal(multiaddrText(socketMultiaddr("::ffff:192.0.2.7", 4001)), "/ip4/192.0.2.7/tcp/4001");
	assert.equal(multiaddrText(socketMultiaddr("2001:db8::1", 4001)), "/ip6/2001:db8::1/tcp/4001");
});
