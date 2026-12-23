// Relay (step 4b.3, PLANUNG R1–R9): a caller reaches a target through a relay node; inside
// runs a complete connection over the items of two duplex calls.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import type { TokenBundle } from "./authorizer.ts";
import { createIdentity, peerIdText, type PeerId } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { multiaddrText, parseMultiaddr, relayBase } from "./multiaddr.ts";
import { connectAddrsWith } from "./dial.ts";
import { heldDir, saveHeld } from "./node.ts";
import { createKeyCache } from "./pq.ts";
import { relayConnect, relayListen, relayMethods } from "./relay.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, closeRpcGracefully, createService, invokeName, isCallError, openStreamName, serveRpc, streamRecv, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { nodeDial, runNode } from "./run.ts";
import { connectHello, type SecureConn } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);

async function node(t: T, json: Record<string, unknown>, own = 2, held: TokenBundle[] = []) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-relay-"));
	writeFileSync(join(dir, "node.seed"), own.toString(16).padStart(2, "0").repeat(32) + "\n");
	for (const b of held) saveHeld(heldDir(join(dir, "node.json")), b);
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

/** The code a stream ends with. */
async function streamCode(c: RpcConn, m: string, args: Parameters<typeof openStreamName>[2]): Promise<number> {
	return code(openStreamName(c, m, args).then((s) => streamRecv(s)));
}

test("a call through the relay (R3–R8)", async (t) => {
	const r = await node(t, { relay: { serve: true } });
	// the target B (seed 31): a node without IP of its own that only serves echo
	const bRel = await dial(t, r, 31, ["node.relay.reserve", "node.relay.accept"]);
	const svc = createService([{ name: "echo", id: 8, handler: (c) => c.args[0] ?? null }]);
	const server = serveNode(svc, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(31) }, failureDelayMs: 0 } });
	const ac = new AbortController();
	t.after(() => ac.abort());
	const listening = relayListen(bRel, server, ac.signal);
	listening.catch(() => {});

	const aRel = await dial(t, r, 32, ["node.relay.connect"]);
	const b = createIdentity(seed(31), "classic").peerId;
	let sc: SecureConn | undefined;
	for (let i = 0; i < 100 && !sc; i++) {
		// until the reservation is there
		sc = await relayConnect(aRel, { profile: "classic", appKey: "test", seed: seed(32), remote: b }, { features: 0n, tokenRefs: [], manifestHash: svc.manifestHash }).catch(async () => {
			await new Promise((res) => setTimeout(res, 20));
			return undefined;
		});
	}
	assert.ok(sc, "relayed connection");
	assert.equal(sc.socket.remoteAddress, undefined, "no IP inside (R8)");
	const inner = serveRpc(sc, undefined, {});
	// 40 KB there and back: several items of at most 16 KiB
	const big = new Uint8Array(40_000).map((_, i) => i & 255);
	assert.deepEqual(await invokeName(inner, "echo", [big]), big);
	// graceful close works over the relay (empty item = end of a direction, R7)
	await closeRpcGracefully(inner, 2000);

	// errors (R2, R4, R5)
	assert.equal(await streamCode(aRel, "node.relay.connect", [createIdentity(seed(33), "classic").peerId]), 503, "no reservation");
	assert.equal(await streamCode(aRel, "node.relay.connect", [createIdentity(seed(32), "classic").peerId]), 400, "not to oneself");
	assert.equal(await streamCode(bRel, "node.relay.accept", [999n]), 404, "unknown conn-id");
	assert.equal(await streamCode(bRel, "node.relay.accept", [-0]), 400, "a float, no conn-id");
	const cRel = await dial(t, r, 33, ["admin.status"]);
	assert.equal(await streamCode(cRel, "node.relay.connect", [b]), 403, "needs a right");

	// a second reservation replaces the first, which ends normally (R3)
	const again = relayListen(bRel, server, ac.signal);
	again.catch(() => {});
	await listening;
	server.close();
});

// The first connection in profile pq only fetches the static key: its end must not overtake
// HELLO_R with the key (found in 4c.9 in Go).
test("first contact in profile pq through the relay (4.1)", async (t) => {
	const ac = new AbortController();
	t.after(() => ac.abort());
	const hs = (own: number, remote?: PeerId) => ({ profile: "pq" as const, appKey: "test", seed: seed(own), keys: createKeyCache(), ...(remote && { remote }) });
	const pqPeer = (own: number) => createIdentity(seed(own), "pq").peerId;
	const serve = (own: number, methods: ServiceMethod[]) => {
		const server = serveNode(createService(methods), { accept: { handshake: hs(own), failureDelayMs: 0 } });
		t.after(() => void server.close());
		return server;
	};
	const relay = serve(0x30, relayMethods()); // without checking rights
	await new Promise<void>((res) => relay.listen(0, "127.0.0.1", res));
	const port = (relay.address() as AddressInfo).port;
	const dialRelay = async (own: number) => {
		const c = serveRpc(await connectHello({ host: "127.0.0.1", port }, hs(own, pqPeer(0x30)), { features: 0n, tokenRefs: [] }), undefined, {});
		t.after(() => closeRpc(c));
		return c;
	};
	const bRel = await dialRelay(0x31);
	await new Promise<void>((reserved, failed) => relayListen(bRel, serve(0x31, []), ac.signal, reserved).catch(failed));
	const aRel = await dialRelay(0x32);
	for (let i = 0; i < 5; i++) {
		// each time with an empty key cache
		const sc = await relayConnect(aRel, hs(0x32, pqPeer(0x31)), { features: 0n, tokenRefs: [] });
		sc.socket.destroy();
	}
});

test("without serve the relay methods are missing (R1)", async (t) => {
	const r = await node(t, {});
	const c = await dial(t, r, 31, ["node.relay.reserve"]);
	assert.equal(await streamCode(c, "node.relay.reserve", []), 404);
});

const token = async (client: number, rights: string[]): Promise<TokenBundle> => (await issueToken(root, { holder: createIdentity(seed(client), "classic").peerId, rights, expires: EXP })) as TokenBundle;
const get = (v: unknown, k: string): unknown => (v instanceof Map ? v.get(k) : (v as Record<string, unknown>)[k]);

test("a node reachable only through its relay (U1–U8)", async (t) => {
	const r = await node(t, { relay: { serve: true } });
	const relayAddr = `/ip4/127.0.0.1/tcp/${r.addresses[0]!.split(":")[1]}/alg-relay/${r.peer}`;
	// B (seed 31) holds a reservation; its token for the relay lies in held/ (U4)
	const b = await node(t, { relay: { use: [relayAddr] } }, 31, [await token(31, ["node.relay.reserve", "node.relay.accept"])]);
	// A dials only the relay address; its token is good at the relay and at B
	const tokens = [await token(32, ["node.relay.connect", "echo", "admin.status", "admin.peers"])];
	let sc: SecureConn | undefined;
	for (let i = 0; i < 100 && !sc; i++) {
		// until the reservation holds
		sc = await connectAddrsWith([parseMultiaddr(relayAddr)], { profile: "classic", appKey: "test", seed: seed(32), remote: b.peerId }, { features: 0n, tokenRefs: tokenRefsOf(tokens) }, { tokens }).catch(async () => {
			await new Promise((res) => setTimeout(res, 50));
			return undefined;
		});
	}
	assert.ok(sc, "over the relay");
	const inner = serveRpc(sc, undefined, { tokens });
	assert.equal(await invokeName(inner, "echo", ["hi"]), "hi");
	// admin.status: the relay is reserved, its address is in the record (U6, U8)
	const st = await invokeName(inner, "admin.status", []);
	const relays = get(st, "relays") as unknown[];
	assert.equal(relays.length, 1);
	assert.equal(get(relays[0], "address"), relayAddr);
	assert.equal(get(relays[0], "reserved"), true);
	assert.ok((get(st, "addresses") as string[]).includes(relayAddr));
	// admin.peers: A came in over the relay (U5), B's own connection to the relay goes out
	const s = await openStreamName(inner, "admin.peers", [false]);
	let into = false;
	let out = false;
	for (;;) {
		const x = await streamRecv(s);
		if (x.done) break;
		into ||= get(x.value, "direction") === "in" && get(x.value, "address") === "relay";
		out ||= get(x.value, "direction") === "out";
	}
	assert.ok(into && out, "in over the relay, out to the relay");
	await closeRpcGracefully(inner, 2000);
});

test("relay addresses (U1, U7)", () => {
	const relay = createIdentity(seed(31), "classic").peerId;
	const ra = parseMultiaddr(`/dns4/relay.example.org/tcp/443/alg-relay/${peerIdText(relay)}`);
	const rb = relayBase(ra)!;
	assert.equal(multiaddrText(rb.base), "/dns4/relay.example.org/tcp/443");
	assert.deepEqual(rb.relay, relay);
	assert.equal(relayBase(parseMultiaddr(`/ip4/1.2.3.4/alg-relay/${peerIdText(relay)}`)), undefined);
});

test("a node dials itself with its own tokens (D4)", async (t) => {
	const b = await node(t, {}, 2);
	const a = await node(t, {}, 3, [await token(3, ["echo"])]);
	const [host, port] = b.addresses[0]!.split(":");
	const c = await nodeDial(a, b.peerId, [parseMultiaddr(`/ip4/${host}/tcp/${port}`)]);
	t.after(() => closeRpc(c));
	assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
});
