import { test } from "node:test"
import assert from "node:assert/strict"
import { effectiveUntil, narrowedTo, peerFromHex, peerToHex, restriction, tokenState, tokenView } from "./token-view.ts"

const block = (kind: "authority" | "attenuation", code: string) => ({ kind, version: 3, revocationId: kind + code.length, code })

test("token view: peer ID text form from hex", () => {
	assert.equal(peerFromHex("hex:00"), "baa")
	assert.equal(peerFromHex("ff"), "b74")
	assert.equal(peerFromHex("hex:666f6f"), "bmzxw6")
	// and back, for a bytes argument
	assert.equal(peerToHex("bmzxw6"), "hex:666f6f")
	assert.equal(peerToHex("baa"), "hex:00")
	const long = "hex:" + "0102030405060708090a0b0c0d0e0f10".repeat(3)
	assert.equal(peerToHex(peerFromHex(long)), long)
	assert.equal(peerToHex("x123"), undefined)
	assert.equal(peerToHex("b1"), undefined)
})

test("token view: authority and attenuations in plain terms", () => {
	const v = tokenView([
		block("authority", `holder(hex:666f6f);\nright("hello");\nright_prefix("admin.");\ngroup("verwalten");\ncheck if time($t), $t < 2027-01-31T00:00:00Z;\n`),
		block("attenuation", `check if method($m), {"hello", "admin.status"}.contains($m);\ncheck if time($t), $t < 2027-01-10T00:00:00Z;\n`),
		block("attenuation", `check if node($n), {hex:666f6f}.contains($n);\ncheck if arg(0, $a), $a == "x";\n`),
	])
	assert.equal(v.holder, "bmzxw6")
	assert.deepEqual(v.rights, ["hello"])
	assert.deepEqual(v.prefixes, ["admin."])
	assert.deepEqual(v.groups, ["verwalten"])
	assert.equal(v.untilMs, Date.parse("2027-01-31T00:00:00Z"))
	assert.deepEqual(v.restrictions[0], [{ kind: "methods", methods: ["hello", "admin.status"] }, { kind: "until", ms: Date.parse("2027-01-10T00:00:00Z") }])
	assert.deepEqual(v.restrictions[1], [{ kind: "nodes", peers: ["bmzxw6"] }, { kind: "other", text: `check if arg(0, $a), $a == "x";` }])
	assert.equal(effectiveUntil(v), Date.parse("2027-01-10T00:00:00Z"))
	assert.deepEqual(narrowedTo(v), ["hello", "admin.status"])
})

test("token view: narrowed by several blocks, state", () => {
	const v = tokenView([block("attenuation", `check if method($m), {"a", "b"}.contains($m);`), block("attenuation", `check if method($m), $m == "b";`)])
	assert.deepEqual(narrowedTo(v), ["b"])
	assert.equal(narrowedTo(tokenView([])), undefined)
	assert.deepEqual(restriction(`check if method("hello") or method($m), $m.starts_with("chat.")`), { kind: "methods", methods: ["hello", "chat.*"] })
	assert.deepEqual(restriction(`check if method("hello")`), { kind: "methods", methods: ["hello"] })
	assert.deepEqual(restriction("check if foo"), { kind: "other", text: "check if foo;" })
	assert.equal(tokenState("none", 10, 20), "expired")
	assert.equal(tokenState("valid", 30, 20), "valid")
	assert.equal(tokenState("invalid", 30, 20), "sealInvalid")
	assert.equal(tokenState("none", undefined, 20), "valid")
})
