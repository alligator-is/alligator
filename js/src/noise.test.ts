import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { parsePeerId } from "./identity.ts";
import { createHandshakeRaw, createInitiator, createResponder, decryptWithAd, encryptWithAd, prologue, readHandshake, writeHandshake } from "./noise.ts";

type Msg = { payload: string; ciphertext: string };
const load = (name: string) => JSON.parse(readFileSync(new URL(`../../spec/vectors/${name}`, import.meta.url), "utf8"));

test("handshake vectors (noise-ik.json)", () => {
	const f = load("noise-ik.json");
	for (const c of f.cases) {
		assert.equal(toHex(prologue("classic", c.app_key)), c.prologue);
		const m: Msg[] = c.messages;
		const hi = createInitiator({ profile: "classic", appKey: c.app_key, seed: fromHex(c.init_seed), remote: parsePeerId(fromHex(c.init_remote_peer_id)), ephemeral: fromHex(c.init_ephemeral) });
		const hr = createResponder({ profile: "classic", appKey: c.app_key, seed: fromHex(c.resp_seed), ephemeral: fromHex(c.resp_ephemeral) });
		const m1 = writeHandshake(hi, fromHex(m[0]!.payload)).message;
		assert.equal(toHex(m1), m[0]!.ciphertext, c.name);
		assert.equal(toHex(readHandshake(hr, m1).payload), m[0]!.payload);
		const w2 = writeHandshake(hr, fromHex(m[1]!.payload));
		assert.equal(toHex(w2.message), m[1]!.ciphertext);
		const r2 = readHandshake(hi, w2.message);
		const ti = r2.transport!;
		const tr = w2.transport!;
		assert.equal(toHex(ti.handshakeHash), c.handshake_hash);
		assert.equal(toHex(tr.handshakeHash), c.handshake_hash);
		assert.equal(toHex(ti.send.k!), c.k1);
		assert.equal(toHex(ti.recv.k!), c.k2);
		m.slice(2).forEach((x, i) => {
			const [from, to] = i % 2 === 0 ? [ti, tr] : [tr, ti];
			const ct = encryptWithAd(from.send, new Uint8Array(0), fromHex(x.payload));
			assert.equal(toHex(ct), x.ciphertext);
			assert.equal(toHex(decryptWithAd(to.recv, new Uint8Array(0), ct)), x.payload);
		});
		for (const wrong of [
			{ profile: "classic" as const, appKey: c.wrong_app_key },
			{ profile: "pq" as const, appKey: c.app_key },
		]) {
			const hw = createResponder({ ...wrong, seed: fromHex(c.resp_seed) });
			assert.throws(() => readHandshake(hw, fromHex(m[0]!.ciphertext)), (e) => isAlligatorError(e, "handshake"));
		}
		const bad = fromHex(m[0]!.ciphertext);
		bad[bad.length - 1]! ^= 1;
		assert.throws(() => readHandshake(createResponder({ profile: "classic", appKey: c.app_key, seed: fromHex(c.resp_seed) }), bad), (e) => isAlligatorError(e, "handshake"));
	}
	for (const s of f.remote_static_small_order) {
		const hs = createHandshakeRaw({ initiator: true, prologue: new Uint8Array(0), staticSecret: new Uint8Array(32).fill(1), remoteStatic: fromHex(s.u) });
		assert.throws(() => writeHandshake(hs, new Uint8Array(0)), (e) => isAlligatorError(e, "handshake"), s.reason);
	}
});

test("cacophony: Noise_IK_25519_ChaChaPoly_BLAKE2s", () => {
	for (const v of load("cacophony-ik.json").vectors) {
		const m: Msg[] = v.messages;
		const hi = createHandshakeRaw({ initiator: true, prologue: fromHex(v.init_prologue), staticSecret: fromHex(v.init_static), remoteStatic: fromHex(v.init_remote_static), ephemeral: fromHex(v.init_ephemeral) });
		const hr = createHandshakeRaw({ initiator: false, prologue: fromHex(v.resp_prologue), staticSecret: fromHex(v.resp_static), ephemeral: fromHex(v.resp_ephemeral) });
		const m1 = writeHandshake(hi, fromHex(m[0]!.payload)).message;
		assert.equal(toHex(m1), m[0]!.ciphertext);
		readHandshake(hr, m1);
		const w2 = writeHandshake(hr, fromHex(m[1]!.payload));
		assert.equal(toHex(w2.message), m[1]!.ciphertext);
		const ti = readHandshake(hi, w2.message).transport!;
		const tr = w2.transport!;
		assert.equal(toHex(ti.handshakeHash), v.handshake_hash);
		m.slice(2).forEach((x, i) => {
			const from = i % 2 === 0 ? ti : tr;
			assert.equal(toHex(encryptWithAd(from.send, new Uint8Array(0), fromHex(x.payload))), x.ciphertext);
		});
	}
});
