import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";
import { createIdentity } from "./identity.ts";
import { cacheGet, cachePut, createManifestCache, decodeManifest, encodeManifest, findMethod, manifestHash, verifyManifest } from "./manifest.ts";

const v = JSON.parse(readFileSync(new URL("../../spec/vectors/manifest.json", import.meta.url), "utf8"));

test("manifest vectors", () => {
	for (const x of v.valid) {
		const b = encodeManifest(x.methods);
		assert.equal(toHex(b), x.hex, x.name);
		assert.equal(toHex(manifestHash(b)), x.manifest_hash, x.name);
		const back = verifyManifest(fromHex(x.hex), fromHex(x.manifest_hash));
		assert.deepEqual(back.map((m) => m.name), x.sorted_names, x.name);
		for (const m of back) assert.deepEqual(findMethod(back, m.name), m, x.name);
	}
	for (const x of v.invalid) assert.throws(() => decodeManifest(fromHex(x.hex)), (e) => isAlligatorError(e, "manifest"), x.reason);
	for (const x of v.invalid_encode) assert.throws(() => encodeManifest(x.methods), (e) => isAlligatorError(e, "manifest"), x.reason);
	for (const x of v.wrong_hash) assert.throws(() => verifyManifest(fromHex(x.hex), fromHex(x.manifest_hash)), (e) => isAlligatorError(e, "manifest-hash"), x.reason);
	assert.throws(() => verifyManifest("not a bstr", manifestHash(Uint8Array.of(0x80))), (e) => isAlligatorError(e, "manifest"));
	assert.equal(findMethod([], "echo"), undefined);
});

test("the error for own methods names them", () => {
	const text = (...m: [string, number][]) => {
		try {
			encodeManifest(m.map(([name, id]) => ({ name, id, kind: 0 })));
		} catch (e) {
			return (e as Error).message;
		}
		return undefined;
	};
	assert.equal(text(["a.x", 8], ["a.y", 8]), 'invalid manifest: methods "a.x" and "a.y" have the same ID 8; every ID may be used once');
	assert.equal(text(["a.x", 8], ["a.x", 9]), 'invalid manifest: two methods are called "a.x"; every name may be used once');
	assert.equal(text(["a.x", 3]), 'invalid manifest: method "a.x": ID 3 is not allowed; use 8 or higher');
	assert.equal(text(["$x", 8]), 'invalid manifest: method name "$x": not empty and without $ in front');
	assert.equal(text(["a.x", 8], ["b.x", 9]), undefined);
});

test("manifest cache with LRU", () => {
	const c = createManifestCache(2);
	const a = createIdentity(new Uint8Array(32).fill(1), "classic").peerId;
	const b = createIdentity(new Uint8Array(32).fill(2), "classic").peerId;
	const h1 = manifestHash(Uint8Array.of(1));
	const h2 = manifestHash(Uint8Array.of(2));
	const m = [{ name: "echo", id: 8, kind: 0 }];
	cachePut(c, a, h1, m);
	cachePut(c, b, h1, []);
	assert.equal(cacheGet(c, a, h2), undefined);
	assert.equal(cacheGet(c, a, h1), m);
	cachePut(c, a, h2, m); // evicts (b, h1)
	assert.equal(cacheGet(c, b, h1), undefined);
	assert.equal(c.entries.size, 2);
	assert.equal(cacheGet(c, a, h1), m);
	// also bounded by bytes: 68 for each of these; one that is too large alone does not stay
	c.maxBytes = 100;
	cachePut(c, a, h1, m);
	assert.deepEqual([cacheGet(c, a, h1), cacheGet(c, a, h2), c.bytes], [m, undefined, 68]);
	cachePut(c, b, h2, [m[0]!, { name: "more", id: 9, kind: 0 }]);
	assert.deepEqual([c.entries.size, c.bytes], [0, 0]);
});
