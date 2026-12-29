/** The handlers of the NOTIFYs of a connection begin in the order of arrival (SPEC 5.6, PLANUNG NO). Same in rust/tests/quic_node.rs and go/notify_order_test.go. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call, notify } from "./api.ts";
import { toHex } from "./bytes.ts";
import { createNodeSlot, methodWithNode } from "./call-node.ts";
import { createIdentity, type PeerId } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { LOCAL_PIPE_PREFIX } from "./local.ts";
import { KIND } from "./manifest.ts";
import { closeRpc, createService, serveRpc, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { runNode, type RunningNode } from "./run.ts";
import { connectHello } from "./transport.ts";

type T = { after: (f: () => void | Promise<void>) => void };
const COUNT = 1200;
const seed = (b: number) => new Uint8Array(32).fill(b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `begun` and `ended`: the numbers in the order in which the handlers came to them. */
type Seen = { begun: number[]; ended: number[] };

/** `note` and `quick` (fast data) end at once, `slow` waits up to 3 ms, each time differently long. */
function methods(seen: Seen): ServiceMethod[] {
	const note = (name: string, id: number, wait: (i: number) => number, describe = {}): ServiceMethod => ({
		name,
		id,
		kind: KIND.notify,
		describe,
		handler: async (c) => {
			const i = c.args[0] as number;
			seen.begun.push(i);
			if (wait(i)) await sleep(wait(i));
			seen.ended.push(i);
			return null;
		},
	});
	return [note("note", 30, () => 0), note("quick", 31, () => 0, { delivery: "fast" }), note("slow", 32, (i) => (i * 7) % 4), { name: "echo", id: 33, handler: (c) => c.args[0]! }];
}

async function until(what: string, ready: () => boolean): Promise<void> {
	for (const end = Date.now() + 10_000; !ready(); await sleep(1)) assert.ok(Date.now() < end, what);
}

/** How many came after one that was sent later. */
function overtaken(numbers: number[]): number {
	let newest = -1;
	return numbers.filter((n) => {
		const late = n < newest;
		newest = Math.max(newest, n);
		return late;
	}).length;
}

async function inOrder(c: RpcConn, seen: Seen): Promise<void> {
	assert.equal(await call(c, "echo", [1]), 1); // admitted: before that NOTIFYs are dropped (8.10)
	for (const name of ["note", "quick", "slow"]) {
		seen.begun.length = seen.ended.length = 0;
		for (let i = 0; i < COUNT; i++) {
			await notify(c, name, [i]);
			// no more at once than the other side takes
			if (i % 20 === 19) await until(`${name} ${i}`, () => seen.ended.length > i);
		}
		assert.equal(seen.begun.length, COUNT);
		assert.equal(overtaken(seen.begun), 0, `${name}: overtaken`);
	}
	// only the part up to the first await is in order, after that they run at the same time
	assert.ok(overtaken(seen.ended) > 0, "slow handlers wait for each other");
}

async function connect(t: T, to: { path: string } | { host: string; port: number }, remote: PeerId): Promise<RpcConn> {
	const hs = { profile: "classic" as const, appKey: "test", seed: seed(1), remote };
	const c = serveRpc(await connectHello(to, hs, { features: 0n, tokenRefs: [] }), undefined, {});
	t.after(() => closeRpc(c));
	return c;
}

async function serve(t: T, own: ServiceMethod[]): Promise<RpcConn> {
	const server = serveNode(createService(own), { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 } });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => void server.close());
	return connect(t, { host: "127.0.0.1", port: (server.address() as AddressInfo).port }, createIdentity(seed(2), "classic").peerId);
}

test("NOTIFYs begin in the order of arrival, over TCP", { timeout: 60_000 }, async (t) => {
	const seen: Seen = { begun: [], ended: [] };
	await inOrder(await serve(t, methods(seen)), seen);
});

test("NOTIFYs begin in the order of arrival, in a whole node", { timeout: 60_000 }, async (t) => {
	const seen: Seen = { begun: [], ended: [] };
	const dir = mkdtempSync(join(tmpdir(), "alligator-order-"));
	writeFileSync(join(dir, "node.seed"), toHex(seed(2)) + "\n");
	// local transport: no token needed (11.1)
	const local = process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}order-${randomBytes(6).toString("hex")}` : join(dir, "node.sock");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local }));
	const n = await runNode(join(dir, "node.json"), { methods: methods(seen) });
	t.after(async () => {
		await n.close();
		rmSync(dir, { recursive: true, force: true });
	});
	await inOrder(await connect(t, { path: local }, n.peerId), seen);
});

test("NOTIFYs that wait for the start of the node begin in the order of arrival", { timeout: 60_000 }, async (t) => {
	const seen: Seen = { begun: [], ended: [] };
	const slot = createNodeSlot();
	const [note, ...others] = methods(seen);
	const c = await serve(t, [methodWithNode(note!, slot), ...others]);
	for (let i = 0; i < 50; i++) await notify(c, "note", [i]);
	assert.equal(await call(c, "echo", [1]), 1); // so all of them have arrived
	assert.deepEqual(seen.begun, []);
	slot.set({} as RunningNode);
	await until("all of them", () => seen.begun.length === 50);
	assert.equal(overtaken(seen.begun), 0);
});
