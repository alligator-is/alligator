import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { isAlligatorError } from "./errors.ts";
import type { Hello } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { createInitiator, createResponder, decryptWithAd, encryptWithAd, endTransport, readHandshake, writeHandshake, type HandshakeConfig, type HandshakeState, type Transport } from "./noise.ts";
import { createKeyCache, pqFinishInitiator, pqHelloI, pqHelloR, rekey, storeStaticKey, type KemRandom } from "./pq.ts";
import { serveNode } from "./limits.ts";
import { closeRpc, createService, invokeName, serveRpc, type RpcConn } from "./rpc.ts";
import { destroy, recv } from "./secure.ts";
import { connectHello } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const NONE = new Uint8Array(0);
const server = createIdentity(seed(2), "pq");
const client = createIdentity(seed(1), "pq");
const zero = (b: Uint8Array) => b.length > 0 && b.every((x) => x === 0);

/** Both sides of a handshake with everything that was secret on the way (SPEC 4). */
function handshake() {
	const ephemeral = seed(7);
	const cc: HandshakeConfig = { profile: "pq", appKey: "test", seed: seed(1), remote: server.peerId, keys: createKeyCache(), ephemeral };
	const cs: HandshakeConfig = { profile: "pq", appKey: "test", seed: seed(2), keys: createKeyCache() };
	const hi = createInitiator(cc);
	const hr = createResponder(cs);
	const chaining: Uint8Array[] = [];
	const step = <T>(hs: HandshakeState, f: () => T): T => {
		chaining.push(hs.ss.ck);
		const r = f();
		chaining.push(hs.ss.ck, hs.ss.cs.k!);
		return r;
	};
	const m1 = step(hi, () => writeHandshake(hi, NONE));
	step(hr, () => readHandshake(hr, m1.message));
	const m2 = step(hr, () => writeHandshake(hr, NONE));
	const r2 = step(hi, () => readHandshake(hi, m2.message));
	return { cc, cs, hi, hr, chaining, ephemeral, ti: r2.transport!, tr: m2.transport! };
}

test("after the handshake its one-time keys are overwritten", () => {
	const { hi, hr, chaining, ephemeral, ti, tr } = handshake();
	assert.ok(zero(hi.e!.secretKey));
	assert.ok(zero(hr.e!.secretKey));
	chaining.forEach((x, i) => assert.ok(zero(x), `chaining key ${i}`));
	assert.deepEqual(ephemeral, seed(7), "a given key stays as it is");
	assert.deepEqual(ti.send.k, tr.recv.k);
	assert.ok(!zero(ti.send.k!) && !zero(ti.recv.k!));
});

test("profile pq: randomness, one-time key and shared secrets are overwritten", () => {
	const { cc, cs, ti, tr } = handshake();
	storeStaticKey(cc.keys!, server.peerId, server.mlkem!.publicKey);
	const taken: Uint8Array[] = [];
	const rnd: KemRandom = {
		take(n) {
			const b = crypto.getRandomValues(new Uint8Array(n));
			taken.push(b);
			return b;
		},
	};
	const h: Hello = { features: 0n, peerId: client.peerId, manifestHash: new Uint8Array(16), tokenRefs: [] };
	const st = pqHelloI(cc, client, h, rnd, false);
	const r: Hello = { features: 0n, manifestHash: new Uint8Array(16), tokenRefs: [] };
	const pq = pqHelloR(cs, server, h, r, rnd)!;
	assert.deepEqual(taken.map((x) => x.length), [64, 32, 32, 32]);
	taken.forEach((x, i) => assert.ok(zero(x), `randomness ${i}`));

	const old = [ti.send.k!, ti.recv.k!, tr.send.k!, tr.recv.k!];
	pqFinishInitiator(cc, client, st, r, ti);
	rekey(tr, false, pq.ssE, pq.ssR, pq.ssI);
	for (const x of [st.dk, st.ssR!, pq.ssE, pq.ssR, pq.ssI, ...old]) assert.ok(zero(x));
	assert.deepEqual(ti.send.k, tr.recv.k);
	assert.deepEqual(ti.recv.k, tr.send.k);
	assert.ok(!zero(ti.send.k!) && !zero(ti.recv.k!));
});

const keys = (t: Transport) => [t.send.k!, t.recv.k!];

test("the keys of a connection that has ended are overwritten, and nothing is encrypted with zeros", () => {
	const { ti, tr } = handshake();
	const ct = encryptWithAd(tr.send, NONE, seed(9));
	endTransport(ti);
	assert.ok(keys(ti).every(zero) && !keys(tr).some(zero));
	assert.throws(() => encryptWithAd(ti.send, NONE, seed(9)));
	assert.throws(() => decryptWithAd(ti.recv, NONE, ct));
});

test("closing a connection overwrites its keys on both sides", async (t) => {
	const service = createService([{ name: "echo", id: 8, handler: (c) => c.args[0]! }]);
	const accepted = Promise.withResolvers<RpcConn>();
	const node = serveNode(service, {
		accept: { handshake: { profile: "pq", appKey: "test", seed: seed(2) }, failureDelayMs: 0 },
		onConn: accepted.resolve,
	});
	await new Promise<void>((r) => node.listen(0, "127.0.0.1", r));
	t.after(() => node.close());
	const { port } = node.address() as AddressInfo;
	const cfg: HandshakeConfig = { profile: "pq", appKey: "test", seed: seed(1), remote: server.peerId };
	const dial = () => connectHello({ host: "127.0.0.1", port }, cfg, { features: 0n, manifestHash: service.manifestHash, tokenRefs: [] });
	const c = serveRpc(await dial(), service, {});
	assert.equal(await invokeName(c, "echo", ["hi"]), "hi");
	const s = await accepted.promise;
	const all = [...keys(c.sc.transport), ...keys(s.sc.transport)];
	assert.ok(!all.some(zero));
	closeRpc(c);
	await s.done;
	assert.ok(all.every(zero));

	// a message that was read just before the end is no error of the other side (9.3)
	const sc = await dial();
	sc.reader.messages.push(seed(9));
	const message = recv(sc);
	destroy(sc);
	await assert.rejects(message, (e) => isAlligatorError(e, "closed"));
});
