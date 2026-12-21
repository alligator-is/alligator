import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { call, source } from "./api.ts";
import { createIdentity } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { KIND } from "./manifest.ts";
import { bufferedBytes, closeRpc, createService, serveRpc } from "./rpc.ts";
import { connectHello } from "./transport.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("Byte-Budget: über dem Budget wird nicht weitergelesen, Abholen gibt frei (SPEC 6.5)", { timeout: 15_000 }, async (t) => {
	const seed = new Uint8Array(32).fill(2);
	const service = createService([
		{ name: "who", id: 8, handler: () => "b" },
		{
			name: "big",
			id: 9,
			kind: KIND.output,
			stream: async (c, _input, output) => {
				const n = c.args[0] as number;
				for (let i = 0; i < n; i++) await output(new Uint8Array(20_000).fill(i));
				return n;
			},
		},
	]);
	const server = serveNode(service, { accept: { handshake: { profile: "classic", appKey: "test", seed }, failureDelayMs: 0 } });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	t.after(() => server.close());
	const port = (server.address() as AddressInfo).port;
	const remote = createIdentity(seed, "classic").peerId;
	const sc = await connectHello({ host: "127.0.0.1", port }, { profile: "classic", appKey: "test", seed: new Uint8Array(32).fill(1), remote }, { features: 0n, tokenRefs: [] });
	const budget = 50_000;
	const c = serveRpc(sc, undefined, { maxBufferedBytes: budget });
	t.after(() => closeRpc(c));

	const s = source(c, "big", [12]);
	const end = Date.now() + 3000;
	while (bufferedBytes(c) <= budget) {
		if (Date.now() > end) assert.fail("Budget nicht erreicht");
		await sleep(5);
	}
	// Die Leseschleife steht: Ein weiterer Aufruf bekommt seine Antwort nicht.
	let answered = false;
	const who = call(c, "who").then((v) => ((answered = true), v));
	await sleep(150);
	assert.equal(answered, false, "Antwort trotz vollem Budget gelesen");
	assert.ok(bufferedBytes(c) <= budget + 65_519, `höchstens eine Nachricht über dem Budget: ${bufferedBytes(c)}`);
	// Abholen gibt frei: alle Items kommen, danach die Antwort.
	let n = 0;
	for await (const v of s) {
		assert.equal((v as Uint8Array)[0], n);
		n++;
	}
	assert.equal(n, 12);
	assert.equal(await s.result, 12);
	assert.equal(await who, "b");
	assert.equal(bufferedBytes(c), 0);
});
