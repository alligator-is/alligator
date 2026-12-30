/**
 * Texts of the built-in methods (PLANUNG MB1). The names come from a real node, the TypeScript one in
 * `js/` (needs `npm ci` there), so a new built-in method without a text makes this test fail.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TEXTS } from "../texts.ts"
import type { MethodInfo } from "../core/identities.ts"
import { createI18nService } from "./i18n-service.ts"
import { filterMethods, isFast, methodDesc, oldText, plainTexts } from "./method-text.ts"

/** Everything that adds built-in methods to a node, only on 127.0.0.1. */
const EVERYTHING = {
	listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, load: true, invite: { groups: ["g"] }, relay: { serve: true },
	nat: { observe: true, dialback: true, punch: true }, dht: { mode: "client", scope: "lan", verify: true }, forward: { ssh: "127.0.0.1:22" },
}

/** `$describe` of a node with everything switched on. The types of `js/` stay out of the check of the app. */
async function describeNode(): Promise<Record<string, { desc?: string }>> {
	const js = (file: string) => import(new URL(`../../../js/src/${file}.ts`, import.meta.url).href)
	const [{ runNode }, { connectHello }, { closeRpc, describe, serveRpc }] = await Promise.all([js("run"), js("transport"), js("rpc")])
	// short under macOS, too, or the socket of the node does not fit (PLANUNG CI16, AK22)
	const dir = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "alligator-texts-"))
	const local = process.platform === "win32" ? `\\\\.\\pipe\\alligator-texts-${randomBytes(6).toString("hex")}` : join(dir, "node.sock")
	writeFileSync(join(dir, "node.seed"), "07".repeat(32) + "\n")
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "method-texts", profile: "classic", local, ...EVERYTHING }))
	const node = await runNode(join(dir, "node.json"))
	try {
		const hs = { profile: "classic", appKey: "method-texts", seed: new Uint8Array(32).fill(3), remote: node.peerId }
		const c = serveRpc(await connectHello({ path: local }, hs, { features: 0n, tokenRefs: [] }), undefined, {})
		try {
			return await describe(c)
		} finally {
			closeRpc(c)
		}
	} finally {
		await node.close()
		rmSync(dir, { recursive: true, force: true })
	}
}

test("built-in methods: every one has a text in every language, and no text is left over", async () => {
	const names = Object.keys(await describeNode()).sort()
	for (const name of ["admin.status", "admin.dht.lookup", "node.conn.hold", "node.load.get", "node.relay.accept", "node.nat.punch", "node.dht.join", "node.forward.open", "node.invite.gone"]) {
		assert.ok(names.includes(name), `${name}: the node offers everything`)
	}
	for (const [lang, catalog] of Object.entries(TEXTS)) {
		const texts = Object.keys(catalog).filter((k) => k.startsWith("method.")).map((k) => k.slice("method.".length)).sort()
		assert.deepEqual(texts, names, `${lang}: "method.<name>" for every built-in method`)
	}
})

test("description of a method: built-in ones in the app's language, others as the node sends them", () => {
	const i18n = createI18nService(undefined, "de")
	const status = { name: "admin.status", desc: "node state" }
	assert.equal(methodDesc(status, i18n.t), "Zustand des Knotens")
	i18n.lang.set("fr")
	assert.equal(methodDesc(status, i18n.t), "État du nœud")
	assert.equal(methodDesc({ name: "admin.new", desc: "of a newer node" }, i18n.t), "of a newer node")
	assert.equal(methodDesc({ name: "hello", desc: "greets" }, i18n.t), "greets")
	assert.equal(methodDesc({ name: "hello" }, i18n.t), undefined)
})

test("an old method: the one to use instead, or that it is going away", () => {
	const i18n = createI18nService(undefined, "en")
	assert.equal(oldText({ replacedBy: "shop.order.v2" }, i18n.t), "This method is old. Use “shop.order.v2” instead.")
	assert.equal(oldText({ deprecated: true }, i18n.t), "This method is going away. The node names no other one for it.")
	assert.equal(oldText({ deprecated: false }, i18n.t), undefined)
	assert.equal(oldText({}, i18n.t), undefined)
})

test("the filter looks at the name and at the description shown", () => {
	const i18n = createI18nService(undefined, "de")
	const methods: MethodInfo[] = [{ name: "hello", kind: 0, desc: "greets" }, { name: "admin.status", kind: 0, desc: "node state" }, { name: "admin.log", kind: 2 }]
	const names = (filter: string) => filterMethods(methods, filter, i18n.t).map((m) => m.name)
	assert.deepEqual(names(""), ["admin.log", "admin.status", "hello"])
	assert.deepEqual(names("ZUSTAND"), ["admin.status"])
	assert.deepEqual(names("node state"), [])
	assert.deepEqual(names("greet"), ["hello"])
	assert.deepEqual(names("admin."), ["admin.log", "admin.status"])
})

test("a map language → text from an older library does not reach the views; everything else stays", () => {
	const map = { en: "greets", de: "begrüßt" }
	const elems = [{ t: "str", desc: map }, { t: "struct", fields: { desc: { t: "str", desc: "a field" }, x: { t: "array", items: { t: "uint", desc: map } } } }]
	const got = plainTexts([
		{ name: "hello", kind: 0, desc: map, usage: map, args: { t: "tuple", elems }, result: { t: "any", enum: [{ desc: map }] } } as unknown as MethodInfo,
		{ name: "count", kind: 2, desc: "counts", usage: "count 5", delivery: "fast" },
	])
	assert.deepEqual(got.map(isFast), [false, true])
	assert.deepEqual(got, [
		{
			name: "hello", kind: 0,
			args: { t: "tuple", elems: [{ t: "str" }, { t: "struct", fields: { desc: { t: "str", desc: "a field" }, x: { t: "array", items: { t: "uint" } } } }] },
			result: { t: "any", enum: [{ desc: map }] },
		},
		{ name: "count", kind: 2, desc: "counts", usage: "count 5", delivery: "fast" },
	])
})
