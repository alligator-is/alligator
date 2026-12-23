import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { blindPublicKey, createBlindedKey, dhtBlindFactor, signBlinded } from "./dht-blind.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity, parsePeerId, peerIdEd25519, verifyEd25519 } from "./identity.ts";
import { netKey } from "./mdns.ts";

type Signed = { name: string; seed: string; factor: string; blind_key: string; blind_scalar: string; message: string; signature: string };
type Vectors = {
	valid: Array<Signed & { peer_id: string; app_key: string; k_net: string; day: number; blind_prefix: string }>;
	factors: Array<Signed & { raw: string }>;
	rejected_keys: Array<{ name: string; key: string }>;
	bad_signatures: Array<{ name: string; blind_key: string; message: string; signature: string }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/dht-blind.json", import.meta.url), "utf8")) as Vectors;

test("DHT blinding: vectors", () => {
	for (const x of v.valid) {
		const peer = parsePeerId(fromHex(x.peer_id));
		assert.equal(toHex(netKey(x.app_key)), x.k_net, x.name);
		const h = dhtBlindFactor(fromHex(x.k_net), peer, x.day);
		assert.equal(toHex(h), x.factor, x.name);
		assert.equal(toHex(blindPublicKey(peerIdEd25519(peer), h)), x.blind_key, x.name);
		const k = createBlindedKey(fromHex(x.seed), h);
		assert.deepEqual([k.publicKey, k.scalar, k.prefix].map(toHex), [x.blind_key, x.blind_scalar, x.blind_prefix], x.name);
		assert.equal(toHex(signBlinded(k, fromHex(x.message))), x.signature, x.name);
		assert.ok(verifyEd25519(fromHex(x.signature), fromHex(x.message), fromHex(x.blind_key)), x.name);
		assert.ok(!verifyEd25519(fromHex(x.signature), fromHex(x.message), peerIdEd25519(peer)), x.name);
	}
	for (const x of v.factors) {
		const k = createBlindedKey(fromHex(x.seed), fromHex(x.raw));
		assert.deepEqual([k.publicKey, k.scalar].map(toHex), [x.blind_key, x.blind_scalar], x.name);
		assert.equal(toHex(blindPublicKey(createIdentity(fromHex(x.seed), "classic").ed25519Public, fromHex(x.factor))), x.blind_key, x.name);
		assert.equal(toHex(signBlinded(k, fromHex(x.message))), x.signature, x.name);
		assert.ok(verifyEd25519(fromHex(x.signature), fromHex(x.message), fromHex(x.blind_key)), x.name);
	}
	for (const x of v.rejected_keys) assert.throws(() => blindPublicKey(fromHex(x.key), new Uint8Array(32)), (e) => isAlligatorError(e), x.name);
	for (const x of v.bad_signatures) assert.ok(!verifyEd25519(fromHex(x.signature), fromHex(x.message), fromHex(x.blind_key)), x.name);
	assert.ok(v.valid.length >= 5 && v.factors.length >= 4 && v.rejected_keys.length >= 5 && v.bad_signatures.length >= 8);
});

test("DHT blinding: random keys, both ways to the blinded key agree", () => {
	for (let i = 0; i < 30; i++) {
		const b = new Uint8Array(randomBytes(96));
		const seed = b.slice(0, 32);
		const h = b.slice(32, 64);
		const k = createBlindedKey(seed, h);
		const pub = blindPublicKey(createIdentity(seed, "classic").ed25519Public, h);
		assert.equal(toHex(pub), toHex(k.publicKey), toHex(b));
		assert.ok(verifyEd25519(signBlinded(k, b.slice(64)), b.slice(64), pub), toHex(b));
	}
	assert.throws(() => blindPublicKey(new Uint8Array(32), new Uint8Array(31)), (e) => isAlligatorError(e, "blind-factor"));
	assert.throws(() => createBlindedKey(new Uint8Array(31), new Uint8Array(32)), (e) => isAlligatorError(e, "seed-length"));
});
