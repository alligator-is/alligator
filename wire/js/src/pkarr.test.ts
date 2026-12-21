import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fromHex, toHex } from "./bytes.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { netKey } from "./mdns.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { createPkarr, fetchPkarr, openPkarr, pkarrKey, pkarrName, pkarrSignable, publishPkarr, servePkarrRelay, z32Decode, z32Encode } from "./pkarr.ts";

const v = JSON.parse(readFileSync(new URL("../../vectors/pkarr.json", import.meta.url), "utf8"));
const idOf = (seed: string, profile: Profile) => createIdentity(fromHex(seed), profile);

test("Vektoren: z-base32, Name, Schlüssel, BEP44-Form", () => {
	for (const c of v.z32) {
		assert.equal(z32Encode(fromHex(c.hex)), c.z32);
		assert.equal(toHex(z32Decode(c.z32)!), c.hex);
	}
	for (const c of v.z32Invalid) assert.equal(z32Decode(c.text), undefined, c.what);
	for (const c of v.identity) {
		const p = idOf(c.seed, c.profile).peerId;
		assert.equal(pkarrName(p), c.name);
		assert.equal(toHex(pkarrKey(netKey(c.appKey), p)), c.key);
	}
	for (const c of v.signable) assert.equal(toHex(pkarrSignable(c.timestampUs, fromHex(c.packet))), c.hex);
});

test("Vektoren: erstellen und öffnen", () => {
	for (const c of v.create) {
		const p = createPkarr(idOf(c.seed, c.profile), netKey(c.appKey), c.addrs.map(parseMultiaddr), c.timestampUs, fromHex(c.nonce));
		assert.equal(toHex(p), c.payload, c.what);
	}
	for (const c of v.open) {
		const r = openPkarr(fromHex(c.payload), idOf(c.seed, c.profile).peerId, netKey(c.appKey), c.nowUs);
		assert.deepEqual("error" in r ? { error: r.error } : { addrs: r.addrs.map(multiaddrText) }, c.error ? { error: c.error } : { addrs: c.addrs }, c.what);
	}
});

test("Relay auf Loopback: veröffentlichen, holen, ältere ablehnen", async () => {
	const relay = await servePkarrRelay({ host: "127.0.0.1", port: 0 });
	const url = `http://127.0.0.1:${relay.port}/`;
	try {
		const id = idOf("02".repeat(32), "classic");
		const kNet = netKey("test");
		const nonce = new Uint8Array(12);
		assert.equal(await fetchPkarr(url, id.peerId), undefined);
		const p2 = createPkarr(id, kNet, [parseMultiaddr("/ip4/203.0.113.9/tcp/4100")], 2_000_000, nonce);
		await publishPkarr(url, id.peerId, p2);
		await publishPkarr(url, id.peerId, p2); // gleiche Nutzlast noch einmal: ok
		await assert.rejects(publishPkarr(url, id.peerId, createPkarr(id, kNet, [], 1_000_000, nonce)), /409/);
		await assert.rejects(publishPkarr(url, idOf("01".repeat(32), "classic").peerId, p2), /400/);
		const got = await fetchPkarr(url, id.peerId);
		assert.deepEqual(got, p2);
		const r = openPkarr(got!, id.peerId, kNet, 3_000_000);
		assert.ok(!("error" in r));
		assert.deepEqual(r.addrs.map(multiaddrText), ["/ip4/203.0.113.9/tcp/4100"]);
		assert.deepEqual(openPkarr(got!, id.peerId, netKey("anderes"), 3_000_000), { error: "decrypt" });
	} finally {
		await relay.close();
	}
});
