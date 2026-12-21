import { test } from "node:test"
import assert from "node:assert/strict"
import { wireSize, bytesIn, bytesPreview, bytesToHex, hexToBytes, isBytes, shortenBytes, sizeText } from "./bytes.ts"

test("hex both ways", () => {
	assert.equal(bytesToHex(new Uint8Array([0, 255, 16])), "hex:00ff10")
	assert.deepEqual([...hexToBytes("hex:00ff10")], [0, 255, 16])
	assert.equal(isBytes("hex:00ff"), true)
	assert.equal(isBytes("hex:0"), false)
	assert.equal(isBytes("hello"), false)
})

test("sizes", () => {
	assert.equal(sizeText(512), "512 B")
	assert.equal(sizeText(1536), "1.5 KB")
	assert.equal(sizeText(100 * 1024), "100 KB")
	assert.equal(sizeText(3.25 * 1024 * 1024), "3.3 MB")
})

test("preview: text when readable, else hex", () => {
	assert.deepEqual(bytesPreview(bytesToHex(new TextEncoder().encode("Grüezi\n"))), { size: 8, text: "Grüezi\n", hex: "47 72 c3 bc 65 7a 69 0a" })
	const bin = bytesPreview("hex:000102ff")
	assert.equal(bin.text, undefined)
	assert.equal(bin.hex, "00 01 02 ff")
	assert.equal(bytesPreview(bytesToHex(new Uint8Array(200)), 4).hex, "00 00 00 00 …")
})

test("bytes in results, shortened for display", () => {
	assert.deepEqual(bytesIn("hex:00"), [{ key: "", hex: "hex:00" }])
	assert.deepEqual(bytesIn({ a: 1, data: "hex:0a" }), [{ key: "data", hex: "hex:0a" }])
	assert.deepEqual(bytesIn([1, "x"]), [])
	assert.deepEqual(shortenBytes({ d: "hex:" + "ab".repeat(40), n: 1 }, 2), { d: "hex:abab… (40 B)", n: 1 })
})

test("size on the wire: bytes count as bytes, not as hex", () => {
	assert.equal(wireSize("hex:" + "00".repeat(1000)), 1005)
	assert.ok(wireSize(["a", 1, { k: "hex:00" }]) < 40)
})
