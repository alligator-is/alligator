import { test } from "node:test"
import assert from "node:assert/strict"
import type { IssuedEntry } from "../core/identities.ts"
import { deviceList, holding, keeps, mayAnything, oldCount, oncePerNode, otherRoots, singles } from "./device-list.ts"
import { FLAG_DEVICE, peerArg, type InviteInfo, type Redemption } from "./invitations.ts"
import { accessRows } from "./invite.ts"

const NOW = 1_800_000_000_000
const S = NOW / 1000
const DAY = 86_400
/** a peer ID as text: the last character has no bits to spare */
const peer = (c: string) => `b${c.repeat(54)}a`
const [ANNA, BEA, MINE] = [peer("a"), peer("b"), peer("c")]

const redeemed = (p: string, days = 90, groups?: string[]): Redemption => ({ peer: peerArg(p), time: S - DAY, until: S + days * DAY, ...(groups ? { groups } : {}) })
const invite = (id: string, r: Redemption[], o: Partial<InviteInfo> = {}): InviteInfo => ({
	id, groups: ["chat"], uses: 0, expires: S + DAY, "valid-s": 90 * DAY, flags: 0, anywhere: false, label: null, created: S - DAY, redeemed: r, ...o,
})
const issued = (holder: string, o: Partial<IssuedEntry> = {}): IssuedEntry => ({
	issuedMs: NOW - 1000, expiresMs: NOW + 30 * DAY * 1000, rootId: "root", profile: "pq", holder, rights: [], prefixes: [], groups: ["read"], out: null, revocationId: "00", ...o,
})
const list = (nodes: Parameters<typeof deviceList>[0], entries: IssuedEntry[] = []) => deviceList(nodes, accessRows(entries, NOW), [MINE], NOW)

test("devices: each one once, with all its rights from invitations and from this app", () => {
	const l = list([
		{ node: 1, invites: [invite("one", [redeemed(ANNA)]), invite("two", [redeemed(ANNA, 5, ["guests"]), redeemed(BEA)])] },
		{ node: 2, invites: [invite("three", [redeemed(ANNA, 1)])] },
	], [issued(ANNA), issued(MINE)])
	assert.deepEqual(l.map((d) => [d.peer, d.kind, d.invites.length, d.signed.length]), [[ANNA, "device", 3, 1], [BEA, "device", 1, 0], [MINE, "node", 0, 1]])
	assert.deepEqual(l[0]!.invites.map((g) => [g.node, g.info.id, g.groups, g.own]), [[1, "one", ["chat"], false], [1, "two", ["guests"], true], [2, "three", ["chat"], false]])
})

test("devices: a node connected twice counts once, by its local connection", () => {
	const n = (id: number, p: string, kind: string) => ({ id, peer: p, kind })
	assert.deepEqual(oncePerNode([n(1, ANNA, "remote"), n(2, BEA, "remote"), n(3, ANNA, "local"), n(4, BEA, "remote")]).map((x) => x.id), [3, 2])
})

test("devices: the note of an invitation only for the one device it was for", () => {
	const note = (i: InviteInfo[]) => list([{ node: 1, invites: i }]).find((d) => d.peer === ANNA)?.note
	assert.equal(note([invite("1", [redeemed(ANNA)], { label: "Anna's laptop" })]), "Anna's laptop")
	assert.equal(note([invite("1", [redeemed(ANNA)], { label: "team", uses: 3 })]), undefined, "others may still redeem it")
	assert.equal(note([invite("1", [redeemed(ANNA), redeemed(BEA)], { label: "team" })]), undefined, "two devices")
	assert.equal(note([invite("1", [redeemed(ANNA)], { label: "one" }), invite("2", [redeemed(ANNA)], { label: "two" })]), undefined, "two invitations")
})

test("devices: an own device stays in front without any other right, a lost one only while something still holds", () => {
	const own = (lost: boolean) => [{ node: 1, devices: [{ peer: peerArg(ANNA), lost, waiting: 0 }] }]
	const [mine] = list(own(false))
	assert.deepEqual([mine!.ownAt, mine!.lost, mayAnything(mine!)], [[1], false, true])
	assert.equal(holding(list(own(false))).length, 1)
	assert.equal(holding(list(own(true))).length, 0)
	assert.equal(oldCount(list(own(true))), 1)
	// what this app signed for the lost device holds until it is revoked: it must not vanish
	const lost = holding(list(own(true), [issued(ANNA)]))
	assert.deepEqual(lost.map((d) => [d.lost, d.signed.length]), [[true, 1]])
	// known as lost at one node only: at the other one it may still do everything
	const half = holding(list([...own(true), { node: 2, devices: [{ peer: peerArg(ANNA), lost: false, waiting: 0 }] }]))
	assert.deepEqual(half.map((d) => [d.lost, d.ownAt]), [[true, [2]]])
})

test("devices: what no longer holds is left out at first, and counted", () => {
	const l = list([{ node: 1, invites: [invite("1", [redeemed(ANNA, -1)])] }], [issued(BEA, { expiresMs: NOW - 1 }), issued(BEA), issued(MINE, { revokedMs: NOW - 5 })])
	assert.deepEqual(holding(l).map((d) => [d.peer, d.signed.map((s) => s.state)]), [[BEA, ["valid"]]])
	assert.equal(oldCount(l), 2)
	assert.deepEqual(l.map((d) => d.peer), [BEA, MINE], "whoever may still do something first")
})

test("devices: revoking one right says how many others stay", () => {
	const entries = [issued(ANNA), issued(ANNA, { groups: ["write"] })]
	const [d] = list([{ node: 1, invites: [invite("1", [redeemed(ANNA)])] }], entries)
	assert.equal(keeps(d!, d!.invites[0]!), 2)
	assert.equal(keeps(d!, [entries[0]!]), 2)
	assert.equal(keeps(d!, entries), 1)
})

test("devices: rights without a group are named", () => {
	assert.deepEqual(singles(issued(ANNA), "everything"), [])
	assert.deepEqual(singles(issued(ANNA, { rights: ["chat.send"], prefixes: ["shop.", ""] }), "everything"), ["chat.send", "shop.*", "everything"])
})

test("devices: who else can give access: foreign master keys, and nodes that do not name theirs", () => {
	const nodes = [1, 2, 3, 4].map((id) => ({ id }))
	const r = otherRoots(nodes, new Map([[1, { value: [{ id: "a" }, { id: "b" }, { id: "c" }] }], [2, { value: [{ id: "a" }] }], [3, { error: { code: "callFailed" } }]]), ["a"])
	assert.deepEqual(r, { others: [{ node: { id: 1 }, n: 2 }], unseen: [{ id: 3 }] })
})
