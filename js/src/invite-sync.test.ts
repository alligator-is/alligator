// Messages to contacts and own devices over a connection that is ending (PLANUNG CI39).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import { loadNodeConfig } from "./config.ts";
import { createIdentity } from "./identity.ts";
import { loadInviteDevices, saveInviteDevices, syncInvites } from "./invite-devices.ts";
import { serveNode } from "./limits.ts";
import { nodeFromConfig } from "./node.ts";
import { callError, closeRpc, CODE, createService, GOAWAY, invoke, openCalls, type RpcConn, sendGoaway, serveRpc } from "./rpc.ts";
import { connectHello } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const contact = createIdentity(seed(2), "classic").peerId;
const lost = createIdentity(seed(7), "classic").peerId;

test("a message waits when the connection is ending, and takes another one that is open: 421 is no refusal", async (t) => {
	const got: Value[] = [];
	let refuse = true;
	let release!: () => void;
	const released = new Promise<void>((r) => (release = r));
	const service = createService([
		{
			name: "node.invite.gone",
			id: 77,
			handler: (c) => {
				if (refuse) throw callError(CODE.goingAway);
				got.push(c.args[0]!);
				return null;
			},
		},
		{ name: "wait", id: 32, handler: async () => (await released, null) },
	]);
	const conns: RpcConn[] = [];
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed: seed(2) }, failureDelayMs: 0 }, onConn: (c) => conns.push(c) });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const dial = async () => {
		const sc = await connectHello({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }, { profile: "classic", appKey: "test", seed: seed(1), remote: contact }, { features: 0n, tokenRefs: [] });
		const c = serveRpc(sc, createService([]));
		conns.push(c);
		return c;
	};
	const dir = mkdtempSync(join(tmpdir(), "alligator-sync-"));
	t.after(() => {
		release();
		for (const c of conns) closeRpc(c);
		server.close();
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});
	writeFileSync(join(dir, "node.seed"), toHex(seed(1)) + "\n");
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "test", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, invite: { groups: ["visitors"] } }));
	const setup = await nodeFromConfig(await loadNodeConfig(join(dir, "node.json")));
	saveInviteDevices(dir, { devices: [], gone: [{ contact, lost }] });
	const waiting = () => loadInviteDevices(dir).gone.length;

	const old = await dial();
	const fresh = await dial();
	assert.deepEqual([await syncInvites(setup, [old]), waiting()], [0, 1], "answered with 421: the $goaway of the contact crossed the message");
	refuse = false;

	void invoke(old, 32, []).catch(() => {}); // keeps it open
	for (let i = 0; openCalls(old) === 0 && i < 1000; i++) await new Promise((r) => setTimeout(r, 5));
	assert.equal(openCalls(old), 1);
	sendGoaway(old, GOAWAY.duplicate);
	assert.deepEqual([await syncInvites(setup, [old]), waiting()], [0, 1], "only one that ends");
	assert.equal(old.closed, false, "the old one is still open");
	assert.deepEqual([await syncInvites(setup, [old, fresh]), waiting()], [1, 0], "over the other one");
	assert.deepEqual(got.map((x) => toHex(x as Uint8Array)), [toHex(lost)]);
});
