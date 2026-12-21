import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { isWireError } from "./errors.ts";
import { createIdentity, mlkemSeed, parsePeerId, parsePeerIdText, peerIdEd25519, peerIdText, peerIdX25519, verifyStaticKey, x25519Private } from "./identity.ts";

type Vectors = {
	identities: Array<{
		seed: string;
		ed25519_public: string;
		x25519_private: string;
		x25519_public: string;
		classic: { peer_id: string; text: string };
		pq: { mlkem_seed: string; mlkem_ek: string; mlkem_ek_hash: string; peer_id: string; text: string };
	}>;
	text_valid: Array<{ text: string; peer_id: string }>;
	invalid_peer_ids: Array<{ peer_id: string; reason: string }>;
	invalid_texts: Array<{ text: string; reason: string }>;
	static_key_mismatch: Array<{ peer_id_of: number; mlkem_ek_of: number; profile: "pq" | "classic" }>;
};

const v: Vectors = JSON.parse(readFileSync(new URL("../../vectors/identity.json", import.meta.url), "utf8"));

test("Identitäten aus den Vektoren", () => {
	for (const x of v.identities) {
		const seed = fromHex(x.seed);
		const c = createIdentity(seed, "classic");
		const q = createIdentity(seed, "pq");
		assert.equal(toHex(c.ed25519Public), x.ed25519_public);
		assert.equal(toHex(x25519Private(seed)), x.x25519_private);
		assert.equal(toHex(peerIdX25519(c.peerId)), x.x25519_public);
		assert.equal(toHex(peerIdX25519(q.peerId)), x.x25519_public);
		assert.equal(toHex(c.peerId), x.classic.peer_id);
		assert.equal(peerIdText(c.peerId), x.classic.text);
		assert.equal(toHex(mlkemSeed(seed)), x.pq.mlkem_seed);
		assert.equal(toHex(q.mlkem!.publicKey), x.pq.mlkem_ek);
		assert.equal(toHex(q.peerId), x.pq.peer_id);
		assert.equal(peerIdText(q.peerId), x.pq.text);
		assert.equal(toHex(peerIdEd25519(q.peerId)), x.ed25519_public);
		assert.equal(toHex(parsePeerIdText(x.classic.text)), x.classic.peer_id);
		assert.equal(toHex(parsePeerIdText(x.pq.text)), x.pq.peer_id);
		verifyStaticKey(q.peerId, fromHex(x.pq.mlkem_ek));
	}
});

test("Textform in Großbuchstaben", () => {
	for (const x of v.text_valid) assert.equal(toHex(parsePeerIdText(x.text)), x.peer_id);
});

test("ungültige Peer-IDs werden abgelehnt", () => {
	for (const x of v.invalid_peer_ids) {
		assert.throws(() => parsePeerId(fromHex(x.peer_id)), (e) => isWireError(e), x.reason);
	}
});

test("ungültige Textformen werden abgelehnt", () => {
	for (const x of v.invalid_texts) {
		assert.throws(() => parsePeerIdText(x.text), (e) => isWireError(e), x.reason);
	}
});

test("falscher statischer Schlüssel wird abgelehnt", () => {
	for (const x of v.static_key_mismatch) {
		const id = v.identities[x.peer_id_of]!;
		const p = fromHex(x.profile === "classic" ? id.classic.peer_id : id.pq.peer_id);
		assert.throws(() => verifyStaticKey(p, fromHex(v.identities[x.mlkem_ek_of]!.pq.mlkem_ek)), (e) => isWireError(e));
	}
});

test("Seed mit falscher Länge", () => {
	assert.throws(() => createIdentity(new Uint8Array(31)), (e) => isWireError(e, "seed-length"));
});
