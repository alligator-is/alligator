import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromHex, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, MAX_DEPTH, type MapKey, type Value } from "./cbor.ts";
import { isWireError } from "./errors.ts";
import { decodeFrames, encodeFrames, frameValue } from "./frames.ts";

type Typed = { t: string; v?: unknown };
const v = JSON.parse(readFileSync(new URL("../../vectors/frames.json", import.meta.url), "utf8"));

/** Baut einen JS-Wert aus der typisierten Form der Vektoren. */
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
	throw new Error("unbekannter Typ " + x.t);
}

test("kanonische Werte", () => {
	assert.equal(v.max_depth, MAX_DEPTH);
	for (const x of v.values) {
		assert.equal(toHex(encodeValue(fromTyped(x.value))), x.hex, x.name);
		assert.equal(toHex(encodeValue(decodeValue(fromHex(x.hex)))), x.hex, x.name);
	}
});

test("ungültige Werte werden abgelehnt", () => {
	for (const x of v.invalid_values) assert.throws(() => decodeValue(fromHex(x.hex)), (e) => isWireError(e, "cbor"), x.reason);
});

test("Frames", () => {
	for (const x of v.frames) {
		const frames = decodeFrames(fromHex(x.hex));
		assert.equal(frames.length, x.frames.length, x.name);
		frames.forEach((f, i) => assert.equal(toHex(encodeValue(frameValue(f))), toHex(encodeValue(fromTyped(x.frames[i]))), x.name));
		assert.equal(toHex(encodeFrames(frames)), x.hex, x.name);
	}
});

test("ungültige Frames werden abgelehnt", () => {
	for (const x of v.invalid_frames) assert.throws(() => decodeFrames(fromHex(x.hex)), (e) => isWireError(e, "cbor"), x.reason);
});

test("echo(\"hi\") kostet 8 + 6 Byte", () => {
	assert.equal(encodeFrames([{ type: "call", id: 5, method: 8, args: ["hi"] }]).length, 8);
	assert.equal(encodeFrames([{ type: "done", id: 5, result: "hi" }]).length, 6);
});

test("Objekte und Maps", () => {
	const b = encodeValue({ b: 1, a: [1.5, -0, 2n ** 60n, null] });
	assert.equal(toHex(b), toHex(encodeValue(new Map<MapKey, Value>([["a", [1.5, -0, 2n ** 60n, null]], ["b", 1]]))));
	const o = decodeValue(b) as { [k: string]: Value };
	assert.equal(Object.getPrototypeOf(o), null);
	assert.deepEqual(Object.keys(o), ["a", "b"]);
	assert.ok(decodeValue(encodeValue(new Map<MapKey, Value>([[1, "x"]]))) instanceof Map);
	assert.throws(() => encodeValue(new Map<MapKey, Value>([[1, "x"], [1n, "y"]])), (e) => isWireError(e, "value"));
	assert.throws(() => encodeValue(undefined as unknown as Value), (e) => isWireError(e, "value"));
	assert.throws(() => encodeValue("\ud800"), (e) => isWireError(e, "value"));
});
