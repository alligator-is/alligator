import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { connectAddrs } from "./dial.ts";
import { isAlligatorError } from "./errors.ts";
import { KEM_KEY_SIZE, type Hello } from "./hello.ts";
import { createIdentity } from "./identity.ts";
import { parseMultiaddr } from "./multiaddr.ts";
import type { HandshakeConfig } from "./noise.ts";
import { cachedStaticKey, createKeyCache, markKeyKnown, storeStaticKey, STATIC_KEY_FETCHED, STATIC_KEY_HASH, STATIC_KEY_WANTED, type KeyCache } from "./pq.ts";
import { acceptHello, connectHello, connectHelloOnce, encodeFrame, createFrameReader, readFrame, recv, send, type AcceptOptions, type SecureConn } from "./transport.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const mh = new Uint8Array(16);
const server = createIdentity(seed(2), "pq");
const client = createIdentity(seed(1), "pq");

function configs(clientKeys: KeyCache, serverKeys: KeyCache): { cc: HandshakeConfig; opts: AcceptOptions } {
	return {
		cc: { profile: "pq", appKey: "test", seed: seed(1), remote: server.peerId, keys: clientKeys },
		opts: { handshake: { profile: "pq", appKey: "test", seed: seed(2), keys: serverKeys }, failureDelayMs: 0 },
	};
}

type PqServer = { port: number; conns: number; bytesIn: number; bytesOut: number; accepted: SecureConn[]; close(): void };

/** Accepts connections and counts connections and bytes at the server. */
async function startServer(opts: AcceptOptions, local: Omit<Hello, "peerId"> = { features: 0n, manifestHash: mh, tokenRefs: [] }): Promise<PqServer> {
	const s: PqServer = { port: 0, conns: 0, bytesIn: 0, bytesOut: 0, accepted: [], close: () => {} };
	const sockets: Socket[] = [];
	const srv = createServer((socket) => {
		s.conns++;
		sockets.push(socket);
		socket.on("data", (d) => (s.bytesIn += d.length));
		const write = socket.write.bind(socket) as (b: Uint8Array) => boolean;
		socket.write = ((b: Uint8Array) => ((s.bytesOut += b.length), write(b))) as typeof socket.write;
		acceptHello(socket, opts, local).then((c) => s.accepted.push(c), () => {});
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	s.port = (srv.address() as { port: number }).port;
	s.close = () => {
		for (const x of sockets) x.destroy();
		srv.close();
	};
	return s;
}

async function roundTrip(c: SecureConn, s: SecureConn) {
	send(c, new TextEncoder().encode("there"));
	assert.equal(new TextDecoder().decode(await recv(s)), "there");
	send(s, new TextEncoder().encode("back"));
	assert.equal(new TextDecoder().decode(await recv(c)), "back");
}

const until = async (f: () => boolean) => {
	for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 5));
};

test("pq: first contact, fetch and normal case with sizes per SPEC 4.1", async () => {
	for (const level of [0, 1]) {
		const { cc, opts } = configs(createKeyCache(), createKeyCache());
		const s = await startServer(opts);
		const pad = 137 * level;
		const c = await connectHello({ host: "127.0.0.1", port: s.port }, cc, { features: BigInt(level), manifestHash: mh, tokenRefs: [] });
		await until(() => s.accepted.length === 1 && s.bytesIn + s.bytesOut === 9632 + 4 * pad);
		assert.equal(s.conns, 2);
		assert.equal(s.bytesIn + s.bytesOut, 9632 + 4 * pad);
		assert.ok(s.accepted[0]!.remoteHello!.staticEk);
		await roundTrip(c, s.accepted[0]!);
		Object.assign(s, { conns: 0, bytesIn: 0, bytesOut: 0 });
		const c2 = await connectHello({ host: "127.0.0.1", port: s.port }, cc, { features: BigInt(level), manifestHash: mh, tokenRefs: [] });
		await until(() => s.accepted.length === 2);
		assert.equal(s.conns, 1);
		assert.deepEqual([s.bytesIn, s.bytesOut], [2467 + pad, 2253 + pad]);
		assert.equal(s.accepted[1]!.remoteHello!.staticEk, undefined);
		await roundTrip(c2, s.accepted[1]!);
		for (const x of [c, c2]) x.socket.destroy();
		s.close();
	}
});

test("pq: known key of the responder (5906 bytes) and forgotten key of the initiator", async () => {
	const keys = createKeyCache();
	const { cc, opts } = configs(keys, createKeyCache());
	storeStaticKey(keys, server.peerId, server.mlkem!.publicKey);
	let s = await startServer(opts);
	let c = await connectHello({ host: "127.0.0.1", port: s.port }, cc, { features: 0n, manifestHash: mh, tokenRefs: [] });
	await until(() => s.accepted.length === 1);
	assert.equal(s.conns, 1);
	assert.equal(s.bytesIn + s.bytesOut, 5906);
	await roundTrip(c, s.accepted[0]!);
	c.socket.destroy();
	s.close();
	// A new server without cache: kem-ct-i = null, reconnect with static-ek-i.
	s = await startServer({ ...opts, handshake: { ...opts.handshake, keys: createKeyCache() } });
	await assert.rejects(connectHelloOnce({ host: "127.0.0.1", port: s.port }, cc, { features: 0n, manifestHash: mh, tokenRefs: [] }), (e) => isAlligatorError(e, STATIC_KEY_WANTED));
	c = await connectHello({ host: "127.0.0.1", port: s.port }, cc, { features: 0n, manifestHash: mh, tokenRefs: [] });
	await until(() => s.accepted.length === 1);
	assert.equal(s.conns, 2);
	await roundTrip(c, s.accepted[0]!);
	c.socket.destroy();
	s.close();
});

test("pq: fetch returns the checked key, foreign keys are rejected", async () => {
	const keys = createKeyCache();
	const { cc, opts } = configs(keys, createKeyCache());
	const s = await startServer(opts);
	await assert.rejects(connectHelloOnce({ host: "127.0.0.1", port: s.port }, cc, { features: 0n, manifestHash: mh, tokenRefs: [] }), (e) => isAlligatorError(e, STATIC_KEY_FETCHED));
	assert.equal(toHex(cachedStaticKey(keys, server.peerId)!), toHex(server.mlkem!.publicKey));
	assert.throws(() => storeStaticKey(createKeyCache(), server.peerId, client.mlkem!.publicKey));
	assert.throws(() => storeStaticKey(createKeyCache(), server.peerId, new Uint8Array(KEM_KEY_SIZE).fill(0xff)));
	s.close();
	// pq against classic fails
	const classic = await startServer({ ...opts, handshake: { ...opts.handshake, profile: "classic" } });
	await assert.rejects(connectHello({ host: "127.0.0.1", port: classic.port }, cc, { features: 0n, manifestHash: mh, tokenRefs: [] }));
	classic.close();
});

test("pq: a peer ID mistyped in its hash part is named as such, also with a dead second address", async () => {
	const keys = createKeyCache();
	const { cc, opts } = configs(keys, createKeyCache());
	const s = await startServer(opts);
	const typo = server.peerId.slice();
	typo[40]! ^= 1;
	const local = { features: 0n, manifestHash: mh, tokenRefs: [] };
	const wrong = { ...cc, remote: typo };
	await assert.rejects(connectHello({ host: "127.0.0.1", port: s.port }, wrong, local), (e) => isAlligatorError(e, STATIC_KEY_HASH));
	assert.equal(s.conns, 1); // no second attempt
	assert.equal(cachedStaticKey(keys, typo), undefined);
	const dead = await startServer(opts);
	dead.close();
	const addrs = [s.port, dead.port].map((p) => parseMultiaddr(`/ip4/127.0.0.1/tcp/${p}`));
	await assert.rejects(connectAddrs(addrs, wrong, local), (e) => isAlligatorError(e, STATIC_KEY_HASH));
	s.close();
});

test("pq: cache evicts the least recently used key", () => {
	const c = createKeyCache(2);
	const ids = [3, 4, 5].map((b) => createIdentity(seed(b), "pq"));
	storeStaticKey(c, ids[0]!.peerId, ids[0]!.mlkem!.publicKey);
	storeStaticKey(c, ids[1]!.peerId, ids[1]!.mlkem!.publicKey);
	cachedStaticKey(c, ids[0]!.peerId);
	storeStaticKey(c, ids[2]!.peerId, ids[2]!.mlkem!.publicKey);
	assert.ok(cachedStaticKey(c, ids[0]!.peerId));
	assert.equal(cachedStaticKey(c, ids[1]!.peerId), undefined);
});

type PqVector = {
	name: string;
	app_key: string;
	features: string;
	outcome: string;
	init_seed: string;
	init_ephemeral: string;
	init_kem_random: string;
	init_has_resp_key: boolean;
	init_resp_knows_key: boolean;
	resp_seed: string;
	resp_ephemeral: string;
	resp_kem_random: string;
	resp_has_init_key: boolean;
	manifest_hash: string;
	messages: string[];
	k1_pq?: string;
	k2_pq?: string;
};
const vectors: { cases: PqVector[] } = JSON.parse(readFileSync(new URL("../../spec/vectors/noise-ik-pq.json", import.meta.url), "utf8"));

/** A peer that only replays messages from the vector; returns the received message. */
async function replay(onSocket: (socket: Socket) => Promise<Uint8Array>) {
	let got!: Promise<Uint8Array>;
	const srv = createServer((socket) => (got = onSocket(socket)));
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	return { port: (srv.address() as { port: number }).port, got: () => got, close: () => srv.close() };
}

for (const v of vectors.cases) {
	test(`pq vector: ${v.name}`, async () => {
		const ini = createIdentity(fromHex(v.init_seed), "pq");
		const res = createIdentity(fromHex(v.resp_seed), "pq");
		const local = { features: BigInt(v.features), manifestHash: fromHex(v.manifest_hash), tokenRefs: [] };
		const [m1, m2] = v.messages.map(fromHex) as [Uint8Array, Uint8Array];

		// initiator against replayed responder
		const keys = createKeyCache();
		if (v.init_has_resp_key) {
			storeStaticKey(keys, res.peerId, res.mlkem!.publicKey);
			if (v.init_resp_knows_key) markKeyKnown(keys, res.peerId);
		}
		const fakeR = await replay(async (socket) => {
			const m = await readFrame(createFrameReader(socket));
			socket.write(encodeFrame(m2));
			return m;
		});
		const cfg: HandshakeConfig = { profile: "pq", appKey: v.app_key, seed: ini.seed, remote: res.peerId, keys, ephemeral: fromHex(v.init_ephemeral), kemRandom: fromHex(v.init_kem_random) };
		const r1 = await connectHelloOnce({ host: "127.0.0.1", port: fakeR.port }, cfg, local).then(
			(c) => ({ c, e: undefined }),
			(e) => ({ c: undefined, e }),
		);
		assert.equal(toHex(await fakeR.got()), toHex(m1));
		fakeR.close();
		if (v.outcome === "ok") {
			assert.equal(toHex(r1.c!.transport.send.k!), v.k1_pq);
			assert.equal(toHex(r1.c!.transport.recv.k!), v.k2_pq);
			r1.c!.socket.destroy();
		} else {
			assert.ok(isAlligatorError(r1.e, v.outcome === "static_key_fetched" ? STATIC_KEY_FETCHED : STATIC_KEY_WANTED), String(r1.e));
			if (v.outcome === "static_key_fetched") assert.ok(cachedStaticKey(keys, res.peerId));
		}

		// responder against replayed initiator
		const rkeys = createKeyCache();
		if (v.resp_has_init_key) storeStaticKey(rkeys, ini.peerId, ini.mlkem!.publicKey);
		const opts: AcceptOptions = {
			handshake: { profile: "pq", appKey: v.app_key, seed: res.seed, keys: rkeys, ephemeral: fromHex(v.resp_ephemeral), kemRandom: fromHex(v.resp_kem_random) },
			failureDelayMs: 0,
		};
		let accepted!: Promise<{ c?: SecureConn; e?: unknown }>;
		const srv = createServer(
			(socket) =>
				(accepted = acceptHello(socket, opts, { features: 0n, manifestHash: fromHex(v.manifest_hash), tokenRefs: [] }).then(
					(c) => ({ c }),
					(e) => ({ e }),
				)),
		);
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
		const { connect } = await import("node:net");
		const sock = connect({ host: "127.0.0.1", port: (srv.address() as { port: number }).port });
		await new Promise((r) => sock.once("connect", r));
		sock.write(encodeFrame(m1));
		assert.equal(toHex(await readFrame(createFrameReader(sock))), toHex(m2));
		const r2 = await accepted;
		if (v.outcome === "ok") {
			assert.equal(toHex(r2.c!.transport.recv.k!), v.k1_pq);
			assert.equal(toHex(r2.c!.transport.send.k!), v.k2_pq);
			r2.c!.socket.destroy();
		} else assert.ok(r2.e);
		sock.destroy();
		srv.close();
	});
}
