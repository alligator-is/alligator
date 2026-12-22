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
		assert.deepEqual(await s.backup("k.root", "E:\\sicherung"), { dir: "E:\\sicherung", files: ["k.root", "k.root.id"] })
		assert.deepEqual(calls.find(([c]) => c === "root_backup")?.[1], { path: "k.root", dir: "E:\\sicherung" })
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
