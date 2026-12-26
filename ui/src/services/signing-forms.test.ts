import { test } from "node:test"
import assert from "node:assert/strict"
import { expiryFromDays, locksIn, rootFor, svgDataUrl } from "./signing-forms.ts"
import { createSigningService } from "./signing-service.ts"
import type { AppError, Invoke } from "../core/identities.ts"

test("expiry in whole days from 1 to 90", () => {
	assert.equal(expiryFromDays("30", 1000), 1000 + 30 * 86_400_000)
	assert.equal(expiryFromDays(" 90 ", 0), 90 * 86_400_000)
	for (const bad of ["0", "91", "1.5", "", "x", "-3"]) assert.equal(expiryFromDays(bad, 0), undefined, bad)
})

test("root by ID, SVG as data URL, time until locking", () => {
	const roots = [{ path: "a.root", rootId: "ra", profile: "pq" as const }, { path: "b.root", rootId: "rb", profile: "classic" as const }]
	assert.equal(rootFor(roots, "rb")?.path, "b.root")
	assert.equal(rootFor(roots, "rc"), undefined)
	assert.equal(svgDataUrl("<svg a=\"#\"/>"), "data:image/svg+xml;charset=utf-8,%3Csvg%20a%3D%22%23%22%2F%3E")
	assert.equal(locksIn(905), "15:05")
	assert.equal(locksIn(undefined), "0:00")
})

test("signing service: commands, unlocked roots, errors reported", async () => {
	const calls: [string, unknown][] = []
	let unlocked: unknown[] = []
	const invoke: Invoke = async <T>(cmd: string, args?: Record<string, unknown>) => {
		calls.push([cmd, args])
		if (cmd === "root_list") return JSON.stringify(unlocked) as T
		if (cmd === "root_unlock") {
			if (args?.passphrase !== "right one!!!!") throw { code: "passphraseWrong" } satisfies AppError
			unlocked = [{ path: args.path, rootId: "r1", profile: "pq", locksInS: 900 }]
			return JSON.stringify(unlocked[0]) as T
		}
		if (cmd === "root_backup") return JSON.stringify({ dir: args?.dir, files: ["k.root", "k.root.id"] }) as T
		if (cmd === "token_issue") return JSON.stringify({ token: "tok", bytes: 3, seal: true, expiresMs: 1, out: null }) as T
		return undefined as T
	}
	const notes: string[] = []
	const s = createSigningService(invoke, { notify: (n: { title: string }) => void notes.push(n.title), notifications: undefined as never, dismiss() {} } as never, undefined)
	try {
		await assert.rejects(s.unlock("k.root", "wrong"))
		assert.deepEqual(notes, ["signing.unlockFailed"])
		const info = await s.unlock("k.root", "right one!!!!")
		assert.equal(info.rootId, "r1")
		assert.equal(s.selected.get(), "k.root")
		assert.equal(s.roots.get().length, 1)
		const t = await s.issue({ root: "k.root", holder: "p", rights: ["echo"], prefixes: [], groups: [], expiresMs: 5 })
		assert.equal(t.token, "tok")
		assert.deepEqual(calls.find(([c]) => c === "token_issue")?.[1], { input: { root: "k.root", holder: "p", rights: ["echo"], prefixes: [], groups: [], expiresMs: 5 } })
		assert.deepEqual(await s.backup("k.root", "E:\\backup"), { dir: "E:\\backup", files: ["k.root", "k.root.id"] })
		assert.deepEqual(calls.find(([c]) => c === "root_backup")?.[1], { path: "k.root", dir: "E:\\backup" })
		unlocked = []
		await s.lock("k.root")
		assert.deepEqual(s.roots.get(), [])
		assert.equal(s.selected.get(), undefined)
	} finally {
		s.dispose()
	}
})

test("signing service: roots the app created or unlocked check zones (4e.6)", async () => {
	const sent: unknown[] = []
	let unlocked: unknown[] = []
	const invoke: Invoke = async <T>(cmd: string, args?: Record<string, unknown>) => {
		if (cmd === "group_roots") sent.push(args?.roots)
		if (cmd === "root_list") return JSON.stringify(unlocked) as T
		if (cmd === "root_unlock") {
			unlocked = [{ path: args?.path, rootId: "r2", profile: "pq", locksInS: 900 }]
			return JSON.stringify(unlocked[0]) as T
		}
		return undefined as T
	}
	const store = new Map<string, unknown>([["signing.knownRoots", ["r1"]]])
	const settings = { get: <T>(k: string, f: T) => (store.has(k) ? store.get(k) : f) as T, set: (k: string, v: unknown) => void store.set(k, v), remove: (k: string) => void store.delete(k) }
	const s = createSigningService(invoke, undefined, undefined, settings)
	try {
		// the kept roots go to the Rust part at start
		assert.deepEqual(sent, [["r1"]])
		await s.unlock("k.root", "pass")
		assert.deepEqual(s.knownRoots.get(), ["r1", "r2"])
		assert.deepEqual(store.get("signing.knownRoots"), ["r1", "r2"])
		assert.deepEqual(sent.at(-1), ["r1", "r2"])
		// locked again: still known (its tokens still count)
		unlocked = []
		await s.refresh()
		assert.deepEqual(s.knownRoots.get(), ["r1", "r2"])
	} finally {
		s.dispose()
	}
})

test("access rows, grantable methods and the invitation text", async () => {
	const { accessRows, grantable, invitationText, parseInvitation } = await import("./invite.ts")
	const e = (holder: string, issuedMs: number, expiresMs: number, revokedMs?: number) =>
		({ issuedMs, expiresMs, rootId: "r", profile: "pq" as const, holder, rights: [], prefixes: [], groups: [], out: null, revokedMs })
	const day = 86_400_000
	const rows = accessRows([e("old", 1, 2), e("b", 5, 10 * day), e("a", 6, 3 * day), e("gone", 7, 50 * day, 8)], day)
	assert.deepEqual(rows.map((r) => [r.entry.holder, r.state, r.daysLeft]), [["a", "valid", 2], ["b", "valid", 9], ["gone", "revoked", 49], ["old", "expired", 0]])
	assert.deepEqual(grantable([{ name: "chat.send", kind: 0 }, { name: "admin.status", kind: 0 }, { name: "$describe", kind: 0 }, { name: "node.load.get", kind: 0 }, { name: "chat.read", kind: 2 }, { name: "chat.send", kind: 0 }]), ["chat.read", "chat.send"])
	const text = invitationText({ ticket: "alg1abc", token: "alt1def", appKey: "mein netz ü" })
	assert.equal(text.split(" ").length, 3)
	assert.deepEqual(parseInvitation(text), { ticket: "alg1abc", tokens: ["alt1def"], appKey: "mein netz ü" })
	assert.deepEqual(parseInvitation("  alg1x\nalt1y alt1z "), { ticket: "alg1x", tokens: ["alt1y", "alt1z"] })
	// upper case (a scanned QR code) and the base32 of RFC 4648
	assert.deepEqual(parseInvitation(text.toUpperCase()), { ticket: "alg1abc", tokens: ["alt1def"], appKey: "mein netz ü" })
	const { base32 } = await import("./invite.ts")
	assert.deepEqual(["", "f", "fo", "foo", "foob", "fooba", "foobar"].map(base32), ["", "my", "mzxq", "mzxw6", "mzxw6yq", "mzxw6ytb", "mzxw6ytboi"])
})

test("holder kind: a node when it is one known here, else another device", async () => {
	const { holderKind } = await import("./invite.ts")
	assert.equal(holderKind("b", ["a", "b"]), "node")
	assert.equal(holderKind("c", ["a"]), "device")
})

test("kept connections: the missing ones; what the web part held itself moves to the Rust part once", async () => {
	const { draftOf, missing, moveKept, OLD_KEY } = await import("./remembered.ts")
	assert.deepEqual(missing([{ peer: "p1", kind: "local" }, { peer: "p1", kind: "network" }], [{ peer: "p1", kind: "network" }]), [{ peer: "p1", kind: "local" }])
	const target = { kind: "network" as const, ticket: "alg1x", appKey: "k", tokens: ["alt1y"] }
	const values = new Map<string, unknown>([[OLD_KEY, [{ target, peer: "p1" }]]])
	const settings = { get: <T>(k: string, d: T) => (values.get(k) as T | undefined) ?? d, set: (k: string, v: unknown) => void values.set(k, v) }
	const kept: unknown[] = []
	const network = { keep: async (t: unknown, peer: string) => void kept.push([t, peer]) }
	await moveKept(network, settings)
	await moveKept(network, settings)
	assert.deepEqual(kept, [[target, "p1"]])
	assert.deepEqual(values.get(OLD_KEY), [])
	// a draft of the form holds nothing that lets someone in (PLANUNG RA8)
	assert.deepEqual(draftOf({ peer: "p1", addr: "a:1", ticket: "alg1x", appKey: "k", tokens: "alt1y" }), { peer: "p1", addr: "a:1", ticket: "", appKey: "", tokens: "" })
})

test("overview: connections of all nodes added up, aligned at the newest sample", async () => {
	const { totalSeries } = await import("./overview.ts")
	const s = (...c: number[]) => c.map((connections, t) => ({ t, connections }))
	assert.deepEqual(totalSeries({ 1: s(1, 2, 3), 2: s(5, 6) }, [1, 2]), [1, 7, 9])
	assert.deepEqual(totalSeries({ 1: s(1) }, [2]), [])
})

test("invitation: addresses of a started node become multiaddrs for the ticket", async () => {
	const { ticketAddrs } = await import("./invite.ts")
	assert.deepEqual(ticketAddrs(["127.0.0.1:4101", "[::1]:4101", "0.0.0.0:4101", "[::]:9", "/ip4/10.0.0.2/tcp/7", "host.local:80", "127.0.0.1:4101", "/ip4/0.0.0.0/udp/4100/quic-v1", "/ip4/127.0.0.1/udp/4100/quic-v1"]),
		["/ip4/127.0.0.1/tcp/4101", "/ip6/::1/tcp/4101", "/ip4/10.0.0.2/tcp/7", "/dns/host.local/tcp/80", "/ip4/127.0.0.1/udp/4100/quic-v1"])
})
