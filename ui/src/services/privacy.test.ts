import { test } from "node:test"
import assert from "node:assert/strict"
import { isId, maskIds, maskIdsIn, maskSecret, secretRanges, withoutSecrets } from "./privacy.ts"

const PEER = "bqgamaaturmw57xux7cdsnasl2tkbgwfv2r4ekx3czrnkzpj7h4mpgfsympq"
const REV = "hex:" + "ab".repeat(32)

test("IDs in text and values are hidden", () => {
	assert.equal(maskIds(`peer ${PEER} connected`), "peer •••••• connected")
	assert.equal(maskIds(`revoked ${REV}`), "revoked ••••••")
	assert.equal(maskIds(`peers.anna alg1${PEER}`), "peers.anna ••••••")
	assert.equal(maskIds("admin.status ok 403 /ip4/127.0.0.1/tcp/4100"), "admin.status ok 403 /ip4/127.0.0.1/tcp/4100")
	assert.deepEqual(maskIdsIn({ "peer-id": PEER, n: 2, list: [PEER, "x"] }), { "peer-id": "••••••", n: 2, list: ["••••••", "x"] })
	assert.equal(isId(PEER), true)
	assert.equal(isId("hello"), false)
})

test("messages never show a whole ticket, invitation or token", () => {
	assert.equal(withoutSecrets(`alg1${PEER} not reachable`), "alg1… not reachable")
	assert.equal(withoutSecrets(`alligator://invite/ali1${PEER}, ALT1${PEER.toUpperCase()}`), "alligator://invite/ali1…, ALT1…")
	assert.equal(withoutSecrets(`${PEER} at /ip4/127.0.0.1/tcp/4100`), `${PEER} at /ip4/127.0.0.1/tcp/4100`)
	assert.equal(withoutSecrets("alg1… / ali1…"), "alg1… / ali1…")
})

test("secrets: dots and the length only", () => {
	assert.equal(maskSecret("secret"), "•••••• (6)")
	assert.equal(maskSecret(""), "")
})

test("ranges to hide in node.json", () => {
	const text = `{\n  "seed": "node.seed",\n  "appKey": "00112233",\n  "roots": ["${PEER}"]\n}`
	const r = secretRanges(text, ["appKey"], false)
	assert.deepEqual(r.map((x) => text.slice(x.start, x.end)), ["00112233"])
	const all = secretRanges(text, ["appKey", "seed"], true)
	assert.deepEqual(all.map((x) => text.slice(x.start, x.end)), ["node.seed", "00112233", PEER])
	assert.deepEqual(secretRanges(`{"appKey": ""}`, ["appKey"], false), [])
})
