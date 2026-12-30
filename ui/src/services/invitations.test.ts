import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
	acceptProblem, countdown, createArg, defaultForm, formProblem, groupsProblem, groupsTaken, inviteConfig, inviteLink, inviteRows, isPublicAddr, looksLikeInvite, omittedWarning, peerArg, peerText, pendingLeft,
	acceptArgs, closable, olderAccept, pendingNext, qrText, redemptionGroups, removable, type InviteInfo, type Pending,
} from "./invitations.ts"
import { peerFromHex } from "./token-view.ts"
import { createInviteService } from "./invite-service.ts"
import { DE } from "../texts/de.ts"
import { EN } from "../texts/en.ts"
import { ES } from "../texts/es.ts"
import { FR } from "../texts/fr.ts"
import { IT } from "../texts/it.ts"

const config = { groups: ["chat", "visitors"], confirm: true }

test("invitations: the form sends only what it chose, within the node's groups", () => {
	const f = defaultForm(config)
	assert.deepEqual(f.groups, [], "two groups to choose from: none chosen yet")
	assert.deepEqual(defaultForm({ groups: ["chat"], confirm: false }).groups, ["chat"])
	assert.equal(formProblem(f, config), "inv.problem.noGroup")
	assert.equal(formProblem({ ...f, groups: ["chat"] }, null), "inv.problem.off")
	assert.equal(formProblem({ ...f, groups: ["admins"] }, config), "inv.problem.groupScope")
	assert.equal(formProblem({ ...f, groups: ["chat"], uses: 101 }, config), "inv.problem.usesRange")
	assert.equal(formProblem({ ...f, groups: ["chat"], label: "ä".repeat(33) }, config), "inv.problem.labelLong")
	assert.equal(formProblem({ ...f, groups: ["chat"] }, config), undefined)
	assert.deepEqual(createArg({ ...f, groups: ["chat"], label: " Anna " }),
		{ groups: ["chat"], uses: 1, expiresS: 86_400, validS: 7_776_000, label: "Anna" }, "no confirm: the node's setting decides")
	assert.deepEqual(createArg({ ...f, groups: ["chat"], mutual: true, net: true, anywhere: true }),
		{ groups: ["chat"], uses: 1, expiresS: 86_400, validS: 7_776_000, mutual: true, net: true, anywhere: true })
	// an own device: the node sets mutual, net and anywhere itself
	const d = defaultForm(config, true)
	assert.deepEqual(d.groups, ["chat", "visitors"])
	assert.deepEqual(createArg({ ...d, mutual: true, net: true }),
		{ groups: ["chat", "visitors"], uses: 1, expiresS: 900, validS: 7_776_000, device: true })
})

test("invitations: link, QR text and what looks like an invitation", () => {
	assert.equal(inviteLink(" ali1abc "), "alligator://invite/ali1abc")
	assert.equal(qrText("ali1abc"), "ALLIGATOR://INVITE/ALI1ABC")
	// every character of the QR text is in the alphanumeric mode of QR codes
	assert.match(qrText("ali1abcxyz234567"), /^[0-9A-Z $%*+\-./:]+$/)
	for (const t of ["ali1abc", "ALI1ABC", "alligator://invite/ali1abc", "https://example.org/join#ali1abc", "meinchat://invite/ali1abc"]) assert.ok(looksLikeInvite(t), t)
	for (const t of ["", "alg1abc", "https://example.org/ali1abc", "alg1abc alt1def key:xyz", "ali1ab!"]) assert.ok(!looksLikeInvite(t), t)
})

test("invitations: a warning only if an address is missing that counts (RF19, RF20)", () => {
	const relay = "/ip4/203.0.113.10/tcp/4100/alg-relay/bpeer"
	const direct = "/ip4/203.0.113.5/tcp/4001"
	const warn = (addrs: string[], omitted: string[] | undefined, o: { net?: boolean, device?: boolean } = {}) =>
		omittedWarning(omitted, { addrs, net: !!o.net, device: !!o.device }).map((k) => k.replace("inv.omitted.", ""))
	// nothing omitted, also from an older node that names nothing
	for (const none of [undefined, []]) for (const addrs of [[], [direct]]) assert.deepEqual(warn(addrs, none, { net: true }), [])
	// a relay is in it: a second one and the direct addresses may be missing
	assert.deepEqual(warn([relay], [relay, direct]), [])
	assert.deepEqual(warn([direct], [direct]), [])
	assert.deepEqual(warn([direct], [relay], { net: true }), ["relay", "router", "net"])
	assert.deepEqual(warn([], [relay, direct], { net: true }), ["relay", "none", "net"])
	assert.deepEqual(warn([direct], [relay], { net: true, device: true }), ["relay", "router", "shorter"])
	assert.deepEqual(warn([direct], [relay]), ["relay", "router", "shorter"])
	assert.deepEqual(warn([], [direct], { net: true, device: true }), ["direct", "none", "shorter"])
	// only addresses of the own network or computer are in it, a public one is missing (RF20)
	const host = "/dns/node.example.org/tcp/4001", lan = "/ip4/192.168.1.5/tcp/4001", loopback = "/ip4/127.0.0.1/tcp/4001", linkLocal = "/ip6/fe80::1/tcp/4001"
	for (const addrs of [[lan], [loopback], [linkLocal], [lan, loopback]]) {
		assert.deepEqual(warn(addrs, [host]), ["public", "local", "announce"], addrs.join(" "))
		assert.deepEqual(warn(addrs, [lan, direct], { net: true, device: true }), ["public", "local", "announce"])
	}
	// a public one or a relay is in it as well
	for (const reached of [direct, host, relay]) assert.deepEqual(warn([loopback, reached], [host]), [], reached)
	// the node has no public one
	assert.deepEqual(warn([loopback], [lan, linkLocal], { net: true }), [])
	assert.deepEqual(warn([lan], ["/dns/nas.local/tcp/1"]), [])
	// the relay counts more: it helps the other device behind any router
	assert.deepEqual(warn([loopback], [relay, host]), ["relay", "router", "shorter"])
	// every part has a text that names neither the key nor the invitation as a placeholder
	for (const k of ["relay", "direct", "public", "router", "none", "local", "net", "shorter", "announce"])
		for (const texts of [DE, EN, FR, IT, ES]) {
			const text = texts[`inv.omitted.${k}`]
			assert.ok(text && !/[{}]/.test(text), k)
		}
})

test("invitations: which addresses are public, as the nodes decide it (vectors of SPEC 2)", () => {
	const { scopes } = JSON.parse(readFileSync(new URL("../../../spec/vectors/lookup.json", import.meta.url), "utf8")) as { scopes: [string, string][] }
	assert.ok(scopes.length > 30)
	for (const [addr, scope] of scopes) assert.equal(isPublicAddr(addr), scope === "public", addr)
	for (const odd of ["", "/", "node.example.org:4001"]) assert.equal(isPublicAddr(odd), false, odd)
})

test("invitations: countdown", () => {
	assert.equal(countdown(0), "0:00")
	assert.equal(countdown(-5), "0:00")
	assert.equal(countdown(65_000), "1:05")
	assert.equal(countdown(1_000 * (3600 + 61)), "1:01:01")
	assert.equal(countdown(1), "0:01")
})

const info = (over: Partial<InviteInfo>): InviteInfo => ({
	id: "0011223344556677", groups: ["chat"], uses: 1, expires: 2000, "valid-s": 3600, flags: 0, anywhere: false, label: null, created: 100, redeemed: [], ...over,
})

test("invitations: list rows, open ones first", () => {
	const rows = inviteRows([
		info({ id: "a", expires: 900, uses: 1, created: 1 }),
		info({ id: "b", expires: 5000, uses: 0, created: 3, flags: 3, redeemed: [{ peer: "hex:01", time: 10, until: 2000 }, { peer: "hex:02", time: 10, until: 1500 }, { peer: "hex:03", time: 5, until: 500 }] }),
		info({ id: "c", expires: 3000, uses: 2, created: 2, flags: 4 }),
		info({ id: "d", expires: 4000, uses: 1, created: 4 }),
	], 1000)
	assert.deepEqual(rows.map((r) => [r.info.id, r.state]), [["c", "open"], ["d", "open"], ["b", "used"], ["a", "expired"]])
	const b = rows.find((r) => r.info.id === "b")!
	assert.deepEqual(b.active.map((r) => r.peer), ["hex:02", "hex:01"], "only tokens that still hold, soonest end first")
	assert.ok(b.confirm && b.mutual && !b.device)
	assert.ok(rows.find((r) => r.info.id === "c")!.device)
	assert.ok(!removable(b))
	assert.ok(removable(rows[0]!))
	// closing is for one that others could still redeem: used up it is closed already, unused it is deleted
	assert.deepEqual(rows.map(closable), [false, false, false, false])
	const [open] = inviteRows([info({ id: "e", expires: 3000, uses: 4, redeemed: [{ peer: "hex:01", time: 10, until: 2000 }] })], 1000)
	assert.ok(closable(open!) && !removable(open!))
})

test("invitations: the groups of a single device", () => {
	const r = { peer: "hex:01", time: 10, until: 2000 }
	assert.deepEqual(redemptionGroups(info({ groups: ["chat"] }), r), ["chat"], "those of the invitation")
	assert.deepEqual(redemptionGroups(info({ groups: ["chat"] }), { ...r, groups: ["ops"] }), ["ops"], "its own, once they were changed")
	assert.equal(groupsTaken(["chat"], ["ops", "chat"]), false)
	assert.equal(groupsTaken(["chat", "ops"], ["ops"]), true)
	const config = { groups: ["a", "b", "c", "d", "e"], confirm: false }
	assert.equal(groupsProblem(["a"], config), undefined)
	assert.equal(groupsProblem([], config), "inv.problem.noGroup")
	assert.equal(groupsProblem(config.groups, config), "inv.problem.tooManyGroups")
	assert.equal(groupsProblem(["x"], config), "inv.problem.groupScope")
	assert.equal(groupsProblem(["a"], null), "inv.problem.off")
})

test("invitations: an own device only on request", () => {
	assert.deepEqual(acceptArgs("ali1x", [], false), ["ali1x"])
	assert.deepEqual(acceptArgs("ali1x", ["chat"], false), ["ali1x", ["chat"]])
	assert.deepEqual(acceptArgs("ali1x", [], true), ["ali1x", null, true])
	// an older node knows only two arguments
	const e = (code: string, text: string) => ({ code: "callFailed", params: { method: "admin.invites.accept", code, text } })
	assert.equal(olderAccept(e("400", "args[1]: type")), true)
	assert.equal(olderAccept(e("400", "args[0]: type")), false)
	assert.equal(olderAccept(e("403", "args[1]: type")), false)
	assert.equal(olderAccept(undefined), false)
})

test("invitations: waiting redemptions from the live stream", () => {
	const p = (id: string, peer: string, since: number, end?: number): Pending => ({ id, peer, label: null, groups: ["chat"], since, ...(end !== undefined ? { end } : {}) })
	let list: Pending[] = []
	list = pendingNext(list, p("a", "hex:01", 20))
	list = pendingNext(list, p("b", "hex:02", 10))
	assert.deepEqual(list.map((x) => x.id), ["b", "a"], "oldest first")
	list = pendingNext(list, p("a", "hex:01", 20, 25))
	assert.deepEqual(list.map((x) => x.id), ["b"], "ended ones leave")
	list = pendingNext(list, p("b", "hex:03", 30))
	assert.equal(list.length, 2, "same invitation, another peer")
	assert.equal(pendingLeft(p("a", "x", 1000), 1000 + 10_000), 100_000)
	assert.equal(pendingLeft(p("a", "x", 1000), 1000 + 200_000), 0)
})

test("invitations: why accepting failed", () => {
	const e = (code: string, text: string) => ({ code: "callFailed", params: { method: "admin.invites.accept", code, text } })
	assert.equal(acceptProblem(e("403", "invite"))?.key, "accept.refused")
	assert.equal(acceptProblem(e("429", "too many invite attempts"))?.key, "accept.tooMany")
	assert.equal(acceptProblem(e("503", "inviting node unreachable"))?.key, "accept.unreachable")
	assert.equal(acceptProblem(e("503", "node cannot dial"))?.key, "accept.cannotDial")
	assert.equal(acceptProblem(e("503", "relay lets no guests through"))?.key, "accept.relayGuests")
	assert.equal(acceptProblem(e("503", "relay busy"))?.key, "accept.relayBusy")
	assert.equal(acceptProblem(e("503", "peer not at the relay"))?.key, "accept.relayAbsent")
	assert.equal(acceptProblem(e("400", "invitation for another network"))?.key, "accept.otherNetwork")
	assert.equal(acceptProblem(e("400", "invitations are off (no invite in node.json)"))?.key, "accept.needsInvite")
	assert.equal(acceptProblem(e("400", "back-groups[0]: scope"))?.key, "accept.backScope")
	assert.equal(acceptProblem(e("400", "invalid invite"))?.key, "accept.bad")
	assert.equal(acceptProblem(e("404", "unknown method"))?.key, "accept.notInviting")
	assert.equal(acceptProblem({ code: "noTauri" }), undefined)
	assert.equal(acceptProblem(new Error("x")), undefined)
})

test("invitations: invite for node.json", () => {
	assert.deepEqual(inviteConfig([" visitors", "chat", "chat", ""]), { groups: ["chat", "visitors"] })
})

test("invitations: the service reads in the Rust part and takes links", async () => {
	const calls: [string, Record<string, unknown> | undefined][] = []
	let send: ((t: string) => void) | undefined
	const invoke = async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
		calls.push([command, args])
		if (command === "invite_inspect") return JSON.stringify({ peer: "bpeer" }) as T
		return undefined as T
	}
	const s = createInviteService(invoke, (on) => { send = on; return "channel" })
	assert.deepEqual(calls[0], ["link_watch", { onLink: "channel" }])
	assert.equal((await s.inspect("ali1x")).peer, "bpeer")
	assert.deepEqual(calls[1], ["invite_inspect", { text: "ali1x" }])
	assert.equal(s.link.get(), undefined)
	send!("alligator://invite/ali1x")
	assert.equal(s.link.get(), "alligator://invite/ali1x")
	await assert.rejects(createInviteService(undefined).inspect("ali1x"), (e: { code: string }) => e.code === "noTauri")
})

test("invitations: peer IDs of results as text, as bytes for arguments", () => {
	const text = peerFromHex("hex:0102ff")
	assert.equal(peerText(text), text)
	assert.equal(peerText("hex:0102ff"), text)
	assert.equal(peerArg(text), "hex:0102ff")
	assert.equal(peerArg("hex:0102ff"), "hex:0102ff")
})
