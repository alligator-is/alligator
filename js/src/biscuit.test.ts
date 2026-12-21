import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_TOKEN_LIMITS, loadBiscuit, tokenPrecheck } from "./biscuit.ts";
import { fromHex } from "./bytes.ts";
import { isAlligatorError } from "./errors.ts";

type Vectors = {
	max_size: number;
	max_blocks: number;
	precheck: Array<{ name: string; token: string; versions?: number[]; error?: string }>;
};
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/token-precheck.json", import.meta.url), "utf8")) as Vectors;

test("precheck per the vectors", () => {
	assert.deepEqual(DEFAULT_TOKEN_LIMITS, { maxSize: v.max_size, maxBlocks: v.max_blocks });
	for (const c of v.precheck) {
		const token = fromHex(c.token);
		if (c.error) assert.throws(() => tokenPrecheck(token), (e) => isAlligatorError(e, `token-${c.error}`), c.name);
		else assert.deepEqual(tokenPrecheck(token), c.versions, c.name);
	}
});

test("biscuit-wasm loads without output and reads a token from the vectors", async (t) => {
	const lines: unknown[] = [];
	t.mock.method(console, "log", (...a: unknown[]) => lines.push(a));
	const b = await loadBiscuit();
	assert.equal(await loadBiscuit(), b, "loaded only once");
	assert.deepEqual(lines, []);
	const root = b.PrivateKey.fromBytes(new Uint8Array(32).fill(7), b.SignatureAlgorithm.Ed25519);
	const token = b.Biscuit.fromBytes(fromHex(v.precheck[1]!.token), root.getPublicKey());
	assert.equal(token.countBlocks(), 2);
});
