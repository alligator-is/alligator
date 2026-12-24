/** What the app shows about the public Mainline DHT (SPEC 2.5, PLANUNG DH21, DH24), as plain functions of `admin.status`. */

/** The tile: text keys with their values. */
export type MainlineTile = { value: string, hint: string, params: Record<string, number>, level?: "warning" }

type Status = { state?: unknown, contacts?: unknown, published?: unknown, "weak-key"?: unknown }
const read = (v: unknown): Status | undefined => typeof v === "object" && v !== null ? v : undefined

/** State, contacts and how many nodes have the own entry, from `mainline` in `admin.status`; `undefined`: it is off. */
export function mainlineTile(mainline: unknown): MainlineTile | undefined {
	const m = read(mainline)
	if (!m) return undefined
	const n = (v: unknown) => typeof v === "number" ? v : 0
	const params = { contacts: n(m.contacts), published: n(m.published) }
	if (m.state === "ready") return { value: "center.tile.mainlineReady", hint: "center.tile.mainlineCount", params }
	if (m.state === "alone") return { value: "center.tile.mainlineAlone", hint: "center.tile.mainlineNobody", params, level: "warning" }
	return { value: "center.tile.mainlineStarting", hint: "center.tile.mainlineCount", params }
}

/** Is `appKey` of a node with Mainline so short that it can be guessed (DQ11)? */
export const mainlineWeakKey = (mainline: unknown): boolean => read(mainline)?.["weak-key"] === true

/** What to know while Mainline is on: strangers see the IP; with a short `appKey` also that it protects too little. */
export function mainlineNotes(mainline: unknown): { key: string, level: "info" | "warning" }[] {
	if (!read(mainline)) return []
	const seen = { key: "center.mainline.seen", level: "info" } as const
	return mainlineWeakKey(mainline) ? [seen, { key: "center.mainline.weakKey", level: "warning" }] : [seen]
}
