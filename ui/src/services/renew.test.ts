import { test } from "node:test"
import assert from "node:assert/strict"
import { allowsText, alsoRevoked, endsSoon, handOver, isReplaced, sameDuration, withOwn } from "./renew.ts"
import { accessRows } from "./invite.ts"
import { nextExpiring, warnings } from "./overview.ts"
import type { INetworkService, IssuedEntry } from "../core/identities.ts"

const day = 86_400_000
const now = 1000 * day
/** Issued 28 days ago for 30 days, so it ends in two; `chat.send` for the holder "p". */
const entry = (o: Partial<IssuedEntry> = {}): IssuedEntry =>
	({ issuedMs: now - 28 * day, expiresMs: now + 2 * day, rootId: "r", profile: "pq", holder: "p", rights: ["chat.send"], prefixes: [], groups: [], out: null, revocationId: "aa", ...o })
const next = (o: Partial<IssuedEntry> = {}) => entry({ issuedMs: now, expiresMs: now + 30 * day, revocationId: "bb", ...o })

test("renewing: the button within seven days and after the end, not earlier", () => {
	const buttons = (e: IssuedEntry) => accessRows([e], now).map((r) => [r.state, r.renew])
	assert.deepEqual(buttons(entry()), [["valid", "button"]])
	assert.deepEqual(buttons(entry({ expiresMs: now + 7 * day })), [["valid", "button"]])
	assert.deepEqual(buttons(entry({ expiresMs: now + 7 * day + 1 })), [["valid", undefined]])
	assert.deepEqual(buttons(entry({ expiresMs: now })), [["expired", "button"]])
	assert.deepEqual(buttons(entry({ revokedMs: 5 })), [["revoked", "button"]])
	// what a partner issued needs the mandate again
	assert.deepEqual(buttons(entry({ groups: ["read"], partner: true })), [["valid", "partner"]])
	assert.deepEqual(buttons(entry({ prefixes: ["chat."] })), [["valid", "partner"]])
})

test("replaced: only by a later one of the same master key for the same holder with at least the same rights", () => {
	const by = (o: Partial<IssuedEntry>, old = entry()) => isReplaced(old, [next(o), old])
	assert.equal(by({}), true)
	assert.equal(by({ rights: ["chat.read", "chat.send"], groups: ["admins"] }), true)
	assert.equal(by({ rights: ["chat.read"] }), false)
	assert.equal(by({ holder: "q" }), false)
	assert.equal(by({ rootId: "other" }), false)
	assert.equal(by({ revokedMs: now }), false)
	assert.equal(by({ expiresMs: now + day }), false)
	assert.equal(by({ rights: ["chat.send"] }, entry({ groups: ["read"] })), false, "a group is missing")
	assert.equal(by({ groups: ["read"], partner: true }, entry({ rights: [], groups: ["read"] })), false, "issued as a partner")
	// areas: the same or a wider one; a wide one is not replaced by single methods
	const partner = (prefixes: string[]) => ({ rights: [], prefixes, partner: true as const })
	assert.equal(by(partner(["chat."]), entry(partner(["chat.room."]))), true)
	assert.equal(by(partner([""]), entry(partner(["chat."]))), true)
	assert.equal(by(partner(["chat.room."]), entry(partner(["chat."]))), false)
	// two of the same end: only the older one, never both
	const a = entry(), b = entry({ issuedMs: now })
	assert.deepEqual([a, b].map((e) => isReplaced(e, [a, b])), [true, false])
})

test("no warning for a replaced one, and none in the list of the next to end", () => {
	const input = (issued: IssuedEntry[]) => ({ nodes: [], run: [], roots: [], issued, now })
	const old = entry(), later = next()
	assert.deepEqual(warnings(input([old])).map((w) => [w.key, w.params.days, w.about]), [["overview.warn.tokenSoon", 2, { access: true }]])
	assert.deepEqual(warnings(input([later, old])), [])
	assert.deepEqual(nextExpiring([later, old], now), [later])
	assert.deepEqual(accessRows([later, old], now).map((r) => [r.entry, r.replaced, r.renew]), [[old, true, undefined], [later, false, undefined]])
	// taking the new one back brings both back
	const back = { ...later, revokedMs: now }
	assert.equal(endsSoon(old, [back, old], now), true)
	assert.equal(warnings(input([back, old])).length, 1)
})

test("revoking the new one ends the one it replaced too, nothing else", () => {
	const later = next(), old = entry()
	const other = entry({ rights: ["files.read"] }), over = entry({ expiresMs: now - 1 }), gone = entry({ revokedMs: 5 }), unknown = entry({ revocationId: undefined })
	assert.deepEqual(alsoRevoked(later, [later, old, other, over, gone, unknown], now), [old])
	assert.deepEqual(alsoRevoked(old, [later, old], now), [], "the old one alone")
})

test("the dialog shows what the last one allows, also what nobody offers now, and suggests the same duration", () => {
	assert.deepEqual(withOwn(["chat.read", "chat.send"], ["chat.send", "files.read"]), ["chat.read", "chat.send", "files.read"])
	assert.deepEqual([1, 7, 30, 90, 28, 60, 365].map((d) => sameDuration(entry({ issuedMs: now, expiresMs: now + d * day }))), [1, 7, 30, 90, 30, 30, 90])
	const text = (o: Partial<IssuedEntry>) => allowsText(entry(o), "all rights", (g) => `group ${g}`)
	assert.equal(text({ groups: ["admins"] }), "chat.send, group admins")
	assert.equal(text({ rights: [], prefixes: ["chat."] }), "chat.*")
	assert.equal(text({ rights: [], prefixes: [""] }), "all rights")
	assert.equal(text({ rights: [] }), "–")
})

test("handing over: the node is told the master key only if it does not trust it", async () => {
	const calls: unknown[] = []
	const network = { admin: async (...a: unknown[]) => (calls.push(a), a[1] === "roots.ls" ? ["r1"] : null) } as unknown as INetworkService
	await handOver(network, 3, "alt1x", "r1", true)
	await handOver(network, 3, "alt1x", "r2")
	assert.deepEqual(calls, [
		[3, "roots.ls", [], true], [3, "tokens.put", ["alt1x"], true],
		[3, "roots.ls", [], false], [3, "tokens.put", ["alt1x", "r2"], false],
	])
})
