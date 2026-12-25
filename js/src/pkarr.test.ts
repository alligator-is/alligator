import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fromHex, toHex } from "./bytes.ts";
import { createIdentity, type Profile } from "./identity.ts";
import { netKey } from "./mdns.ts";
import { multiaddrText, parseMultiaddr } from "./multiaddr.ts";
import { pkarrKey, pkarrSignable, z32Decode, z32Encode } from "./pkarr.ts";
import { createPkarr, fetchPkarr, findPkarr, openPkarr, pkarrDays, pkarrName, publishPkarr, servePkarrRelay } from "./pkarr-relay.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/pkarr.json", import.meta.url), "utf8"));
const idOf = (seed: string, profile: Profile) => createIdentity(fromHex(seed), profile);

test("vectors: z-base32, name, key, BEP44 form", () => {
	for (const c of v.z32) {
		assert.equal(z32Encode(fromHex(c.hex)), c.z32);
		assert.equal(toHex(z32Decode(c.z32)!), c.hex);
	}
	for (const c of v.z32Invalid) assert.equal(z32Decode(c.text), undefined, c.what);
	for (const c of v.identity) {
		const p = idOf(c.seed, c.profile).peerId;
		assert.equal(pkarrName(netKey(c.appKey), p, c.day), c.name);
		assert.equal(toHex(pkarrKey(netKey(c.appKey), p)), c.key);
	}
	for (const c of v.days) assert.deepEqual(pkarrDays(c.nowMs), c.days);
	for (const c of v.signable) assert.equal(toHex(pkarrSignable(c.timestampUs, fromHex(c.packet))), c.hex);
});

test("vectors: create and open", () => {
	for (const c of v.create) {
		const p = createPkarr(idOf(c.seed, c.profile), netKey(c.appKey), c.addrs.map(parseMultiaddr), c.timestampUs, fromHex(c.nonce));
		assert.deepEqual({ name: p.name, payload: toHex(p.payload) }, { name: c.name, payload: c.payload }, c.what);
	}
	for (const c of v.open) {
		const r = openPkarr(fromHex(c.payload), idOf(c.seed, c.profile).peerId, netKey(c.appKey), c.nowUs, c.day);
		assert.deepEqual("error" in r ? { error: r.error } : { addrs: r.addrs.map(multiaddrText) }, c.error ? { error: c.error } : { addrs: c.addrs }, c.what);
	}
});

test("relay on loopback: publish, find under today and yesterday, reject older", async () => {
	const relay = await servePkarrRelay({ host: "127.0.0.1", port: 0 });
	const url = `http://127.0.0.1:${relay.port}/`;
	try {
		const id = idOf("02".repeat(32), "classic");
		const [kNet, other] = [netKey("test"), netKey("other")];
		const day = 20_000;
		const midnight = day * 86_400_000;
		const nonce = new Uint8Array(12);
		const entry = (ms: number, addr: string) => createPkarr(id, kNet, [parseMultiaddr(addr)], ms * 1000, nonce);
		const find = async (ms: number, keys = [kNet]) => (await findPkarr(url, id.peerId, keys, ms)).map(multiaddrText);
		assert.deepEqual(await find(midnight), []);
		const late = entry(midnight - 60_000, "/ip4/203.0.113.9/tcp/4100");
		await publishPkarr(url, late.name, late.payload);
		await publishPkarr(url, late.name, late.payload); // same payload once more: ok
		const older = entry(midnight - 61_000, "/ip4/203.0.113.9/tcp/4100");
		assert.equal(older.name, late.name);
		await assert.rejects(publishPkarr(url, older.name, older.payload), /409/);
		await assert.rejects(publishPkarr(url, pkarrName(other, id.peerId, day - 1), late.payload), /400/);
		assert.deepEqual(await fetchPkarr(url, late.name), late.payload);
		// in the first hour of a day the entry of the day before still counts, the newer one wins
		assert.deepEqual(await find(midnight + 1000), ["/ip4/203.0.113.9/tcp/4100"]);
		assert.deepEqual(await find(midnight + 3_600_000), []);
		const today = entry(midnight + 60_000, "/ip4/203.0.113.10/tcp/4100");
		assert.notEqual(today.name, late.name);
		await publishPkarr(url, today.name, today.payload);
		assert.deepEqual(await find(midnight + 120_000), ["/ip4/203.0.113.10/tcp/4100"]);
		// who does not know the network key finds nothing; an older key is asked after the new one (2.6)
		assert.deepEqual(await find(midnight + 120_000, [other]), []);
		assert.deepEqual(await find(midnight + 120_000, [other, kNet]), ["/ip4/203.0.113.10/tcp/4100"]);
	} finally {
		await relay.close();
	}
});
