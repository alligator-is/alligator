import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, isInt, isUint, MAX_DEPTH, type MapKey, type Value } from "./cbor.ts";
import { isAlligatorError } from "./errors.ts";
import { callWithId, decodeFrames, encodeFrames, frameValue } from "./frames.ts";

type Typed = { t: string; v?: unknown };
const v = JSON.parse(readFileSync(new URL("../../spec/vectors/frames.json", import.meta.url), "utf8"));

/** Builds a JS value from the typed form of the vectors. */
function fromTyped(x: Typed): Value {
	switch (x.t) {
		case "null":
			return null;
		case "bool":
			return x.v as boolean;
		case "int": {
			const b = BigInt(x.v as string);
			return Number.isSafeInteger(Number(b)) && BigInt(Number(b)) === b ? Number(b) : b;
		}
		case "float": {
			const s = x.v as string;
			return s === "-0" ? -0 : Number(s);
		}
		case "bytes":
			return fromHex(x.v as string);
		case "text":
			return x.v as string;
		case "array":
			return (x.v as Typed[]).map(fromTyped);
		case "map":
			return new Map((x.v as Array<[Typed, Typed]>).map(([k, e]) => [fromTyped(k) as MapKey, fromTyped(e)]));
	}
	throw new Error("unknown type " + x.t);
}

test("canonical values", () => {
	assert.equal(v.max_depth, MAX_DEPTH);
	for (const x of v.values) {
		assert.equal(toHex(encodeValue(fromTyped(x.value))), x.hex, x.name);
		assert.equal(toHex(encodeValue(decodeValue(fromHex(x.hex)))), x.hex, x.name);
	}
});

test("isInt and isUint tell integers from the floats -0 and 2^64", () => {
	for (const x of [0, 1, 2 ** 53 - 1]) assert.ok(isInt(x) && isUint(x), String(x));
	for (const x of [-1, -(2 ** 63), 2 ** 53, 2n ** 53n, -1n]) assert.ok(isInt(x) && !isUint(x), String(x));
	for (const x of [-0, 0.5, 2 ** 64, -(2 ** 64), Infinity, NaN, "1", null, undefined]) assert.ok(!isInt(x) && !isUint(x), String(x));
	assert.throws(() => encodeValue(new Map([[2 ** 64, 1]])), (e) => isAlligatorError(e, "value"), "float as key");
});

test("invalid values are rejected", () => {
	for (const x of v.invalid_values) assert.throws(() => decodeValue(fromHex(x.hex)), (e) => isAlligatorError(e, "cbor"), x.reason);
});

test("Frames", () => {
	for (const x of v.frames) {
		const frames = decodeFrames(fromHex(x.hex));
		assert.equal(frames.length, x.frames.length, x.name);
		frames.forEach((f, i) => assert.equal(toHex(encodeValue(frameValue(f))), toHex(encodeValue(fromTyped(x.frames[i]))), x.name));
		assert.equal(toHex(encodeFrames(frames)), x.hex, x.name);
	}
});

test("invalid frames are rejected", () => {
	for (const x of v.invalid_frames) assert.throws(() => decodeFrames(fromHex(x.hex)), (e) => isAlligatorError(e, "cbor"), x.reason);
});

test("echo(\"hi\") costs 8 + 6 bytes", () => {
	assert.equal(encodeFrames([{ type: "call", id: 5, method: 8, args: ["hi"] }]).length, 8);
	assert.equal(encodeFrames([{ type: "done", id: 5, result: "hi" }]).length, 6);
});

test("a CALL encoded with the largest ID and given another one is what encoding it with that ID yields", () => {
	const call = (id: number) => encodeFrames([{ type: "call", id, method: 300, args: ["a", Uint8Array.of(1, 2)] }]);
	for (const id of [0, 1, 23, 24, 255, 256, 65535, 65536, 2 ** 32 - 1, 2 ** 32, Number.MAX_SAFE_INTEGER])
		assert.equal(toHex(callWithId(call(Number.MAX_SAFE_INTEGER), id)), toHex(call(id)), `${id}`);
});

test("objects and maps", () => {
	const b = encodeValue({ b: 1, a: [1.5, -0, 2n ** 60n, null] });
	assert.equal(toHex(b), toHex(encodeValue(new Map<MapKey, Value>([["a", [1.5, -0, 2n ** 60n, null]], ["b", 1]]))));
	const o = decodeValue(b) as { [k: string]: Value };
	assert.equal(Object.getPrototypeOf(o), null);
	assert.deepEqual(Object.keys(o), ["a", "b"]);
	assert.ok(decodeValue(encodeValue(new Map<MapKey, Value>([[1, "x"]]))) instanceof Map);
	assert.throws(() => encodeValue(new Map<MapKey, Value>([[1, "x"], [1n, "y"]])), (e) => isAlligatorError(e, "value"));
	assert.throws(() => encodeValue(undefined as unknown as Value), (e) => isAlligatorError(e, "value"));
	assert.throws(() => encodeValue("\ud800"), (e) => isAlligatorError(e, "value"));
});

test("the text of an ERROR has at most 1024 bytes, when sent and when read (IN12)", () => {
	const long = "\u00fc".repeat(2000);
	const sent = encodeFrames([{ type: "error", id: 1, code: 400, message: long }]);
	const f = { type: "error", id: 1, code: 400, message: "\u00fc".repeat(512) };
	assert.deepEqual([decodeFrames(sent), sent.length < 1040], [[f], true]);
	assert.deepEqual(decodeFrames(encodeValue([4, 1, 400, long])), [f]);
});
