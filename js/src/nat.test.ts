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
import { toHex } from "./bytes.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { socketMultiaddr } from "./nat.ts";
import { checkReach, helpersFor, natHelpers, observedAddrs, reachCandidates, reachHeard, reachRecord, type Heard } from "./reach.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, createService, invokeName, isCallError, remoteManifest, serveRpc, type RpcConn } from "./rpc.ts";
import { runNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);

async function node(t: T, json: Record<string, unknown>, s = 2) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-nat-"));
	writeFileSync(join(dir, "node.seed"), toHex(seed(s)) + "\n");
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
async function listener(t: T, client: number, heard?: (peer: Uint8Array) => void): Promise<number> {
	const server = serveNode(createService([]), { ...(heard ? { heard } : {}), accept: { handshake: { profile: "classic", appKey: "test", seed: seed(client) }, failureDelayMs: 0 } });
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
	// no QUIC in TypeScript (3.2)
	assert.equal(await code(invokeName(c, "node.nat.dialback", [parseMultiaddr("/ip4/127.0.0.1/udp/1/quic-v1")])), 400);
	assert.equal(c.sc.remoteHello!.features & 64n, 0n);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [parseMultiaddr("/ip4/10.1.2.3/tcp/1")])), 403);

	const port = await listener(t, 3);
	const target = parseMultiaddr(`/ip4/127.0.0.1/tcp/${port}`);
	assert.equal(await invokeName(c, "node.nat.dialback", [target]), true);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [target])), 429, "once per minute and caller");
	// another caller: there listens the identity of 3, not of 4 → false
	const c4 = await dial(t, n, 4, ["admin.status"]);
	assert.equal(await invokeName(c4, "node.nat.dialback", [target]), false);
	// hole punching only over a relay (12.4, P1)
	assert.equal(await code(invokeName(c, "node.nat.punch", [[target]])), 403);
	// eight addresses in a minute (9.2)
	for (let i = 1; i < 8; i++) assert.equal(await invokeName(c, "node.nat.dialback", [parseMultiaddr(`/ip4/127.0.0.1/tcp/${await listener(t, 3)}`)]), true);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [parseMultiaddr("/ip4/127.0.0.1/tcp/1")])), 429);
});

test("nat false removes the methods", async (t) => {
	const n = await node(t, { nat: false });
	const c = await dial(t, n, 3, ["admin.status"]);
	assert.equal(await code(invokeName(c, "node.nat.observed", [])), 404);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [])), 404);
	assert.equal(await code(invokeName(c, "node.nat.punch", [[]])), 404);
});

test("node.nat.punch only with a TCP address to listen on (12.4, P1)", async (t) => {
	const a = await node(t, { mode: "open" });
	const b = await node(t, { mode: "open", listen: [] }, 3);
	const [host, port] = a.addresses[0]!.split(":");
	const c = await b.dial(a.peerId, [parseMultiaddr(`/ip4/${host}/tcp/${port}`)]);
	assert.ok((await remoteManifest(c)).some((m) => m.name === "node.nat.punch"), "a listens");
	const names = (await remoteManifest(await a.connect(b.peerId))).map((m) => m.name);
	assert.ok(names.includes("node.nat.observed"));
	assert.ok(!names.includes("node.nat.punch") && !names.includes("node.nat.sync"), "b does not listen");
});

test("nat parts on their own: only observed (Y1, Y2)", async (t) => {
	const n = await node(t, { nat: { dialback: false, punch: false } });
	const c = await dial(t, n, 3, ["admin.status"]);
	assert.ok((await invokeName(c, "node.nat.observed", [])) instanceof Uint8Array);
	assert.equal(await code(invokeName(c, "node.nat.dialback", [])), 404);
	assert.equal(await code(invokeName(c, "node.nat.punch", [[]])), 404);
	await assert.rejects(n.holePunch(c), "hole punching off");
});

test("socketMultiaddr maps IPv4 in IPv6", () => {
	assert.equal(multiaddrText(socketMultiaddr("::ffff:192.0.2.7", 4001)), "/ip4/192.0.2.7/tcp/4001");
	assert.equal(multiaddrText(socketMultiaddr("2001:db8::1", 4001)), "/ip6/2001:db8::1/tcp/4001");
});

async function freePort(): Promise<number> {
	const { createServer } = await import("node:net");
	const s = createServer();
	await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
	const p = (s.address() as AddressInfo).port;
	await new Promise((r) => s.close(r));
	return p;
}

test("reachability by majority (E1–E6)", async (t) => {
	const heard: Heard = {};
	const conns: RpcConn[] = [];
	for (let i = 0; i < 3; i++) conns.push(await dial(t, await node(t, {}), 3, ["admin.status"]));
	// the three nodes share a seed: one helper per peer ID (E1)
	assert.equal((await natHelpers(conns)).length, 1);
	const observed = await observedAddrs(conns);
	assert.equal(observed.length, 3);
	assert.deepEqual(reachCandidates([], observed, [{ host: "0.0.0.0", port: 4001 }]), [], "loopback is no candidate (E2)");

	const a = parseMultiaddr(`/ip4/127.0.0.1/tcp/${await listener(t, 3, (p) => reachHeard(heard, p))}`);
	const b = parseMultiaddr(`/ip4/127.0.0.1/tcp/${await freePort()}`);
	assert.deepEqual(await checkReach(conns, observed, [a, b], heard), { state: "public", reachable: [a], unreachable: [b] });
	const c = parseMultiaddr(`/ip4/127.0.0.1/tcp/${await freePort()}`);
	assert.equal((await checkReach(conns, observed, [c], heard)).state, "private");
	// the same address again within a minute: 429 from every helper, so open (E6)
	assert.equal((await checkReach(conns, observed, [c], heard)).state, "unknown");
	assert.deepEqual(await checkReach(conns.slice(0, 2), observed, [a], heard), { state: "unknown", reachable: [], unreachable: [] });
	// the helpers say that they reach it, but nobody has come: the word alone does not count
	const d = parseMultiaddr(`/ip4/127.0.0.1/tcp/${await listener(t, 3)}`);
	assert.deepEqual(await checkReach(conns, observed, [d], heard), { state: "unknown", reachable: [], unreachable: [] });
	assert.equal(heard.peers, undefined, "nothing is kept after the check");
});

test("candidates and record (E2, E4)", () => {
	const m = parseMultiaddr;
	const record = [m("/ip4/203.0.113.5/tcp/4001"), m("/ip4/192.168.1.9/tcp/4001")];
	const observed = [m("/ip4/198.51.100.7/tcp/53311"), m("/ip4/198.51.100.7/tcp/53999"), m("/ip4/10.0.0.2/tcp/1234")];
	const listen = [
		{ host: "0.0.0.0", port: 4001 },
		{ host: "0.0.0.0", port: 4002 },
		{ host: "::", port: 4003 },
	];
	assert.deepEqual(reachCandidates(record, observed, listen), [m("/ip4/203.0.113.5/tcp/4001"), m("/ip4/198.51.100.7/tcp/4001"), m("/ip4/198.51.100.7/tcp/4002")]);
	// IPv6 only with the IPv6 ports (PLANUNG J6)
	assert.deepEqual(reachCandidates([], [m("/ip6/2001:db8:2::10/tcp/50000"), undefined], listen), [m("/ip6/2001:db8:2::10/tcp/4003")]);
	const r = { state: "public" as const, reachable: [m("/ip4/198.51.100.7/tcp/4001")], unreachable: [m("/ip4/203.0.113.5/tcp/4001")] };
	assert.deepEqual(reachRecord(record, r), [m("/ip4/192.168.1.9/tcp/4001"), m("/ip4/198.51.100.7/tcp/4001")]);
});

test("helpers by observed IP (PLANUNG J5)", () => {
	const m = parseMultiaddr;
	const observed = [m("/ip4/198.51.100.7/tcp/1"), m("/ip6/2001:db8:2::10/tcp/2"), undefined, m("/ip6/2001:db8:2::10/tcp/3"), m("/ip4/198.51.100.7/tcp/4")];
	assert.deepEqual(helpersFor(observed, m("/ip6/2001:db8:2::10/tcp/4100")), [1, 3]);
	assert.deepEqual(helpersFor(observed, m("/ip4/198.51.100.7/tcp/4100")), [0, 4]);
	assert.deepEqual(helpersFor(observed, m("/ip4/203.0.113.9/tcp/4100")), []);
});

test("admin.status shows reach and addresses (E5)", async (t) => {
	const n = await node(t, {});
	const v = (await invokeName(await dial(t, n, 4, ["admin.status"]), "admin.status", [])) as Record<string, unknown>;
	assert.equal(v.reach, "unknown");
	assert.ok(Array.isArray(v.addresses));
});

