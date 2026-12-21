// Relay (step 4b.3, PLANUNG R1–R9): a caller reaches a target through a relay node; inside
// runs a complete connection over the items of two duplex calls.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { tokenRefsOf } from "./access.ts";
import type { TokenBundle } from "./authorizer.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { relayConnect, relayListen } from "./relay.ts";
import { createRoot, issueToken, rootIdText } from "./roots.ts";
import { closeRpc, closeRpcGracefully, createService, invokeName, isCallError, openStreamName, serveRpc, streamRecv, type RpcConn } from "./rpc.ts";
import { runNode } from "./run.ts";
import { connectHello, type SecureConn } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const seed = (b: number) => new Uint8Array(32).fill(b);
const root = createRoot(seed(7), "classic");
const EXP = new Date(Date.now() + 30 * 86_400_000);

async function node(t: T, json: Record<string, unknown>) {
	const dir = mkdtempSync(join(tmpdir(), "alligator-relay-"));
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
	const cRel = await dial(t, r, 33, ["admin.status"]);
	assert.equal(await streamCode(cRel, "node.relay.connect", [b]), 403, "needs a right");

	// a second reservation replaces the first, which ends normally (R3)
	const again = relayListen(bRel, server, ac.signal);
	again.catch(() => {});
	await listening;
	server.close();
});

test("without serve the relay methods are missing (R1)", async (t) => {
	const r = await node(t, {});
	const c = await dial(t, r, 31, ["node.relay.reserve"]);
	assert.equal(await streamCode(c, "node.relay.reserve", []), 404);
});
