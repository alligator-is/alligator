/** The tile for the node's own DHT (SPEC 2.4, PLANUNG DH19), as a plain function of `admin.status`. */

/** What the tile shows: text keys with their values. */
export type DhtTile = { value: string, hint: string, params: Record<string, number>, level?: "warning" }

/**
 * Role, contacts and how many servers have the node's own entry, from `dht` in `admin.status`. With
 * `"dht.verify"` (then `verified` is a number, else null) only contacts that have shown a token count.
 * `undefined`: the DHT is off, or the node is too old to have one.
 */
export function dhtTile(dht: unknown): DhtTile | undefined {
	if (typeof dht !== "object" || dht === null) return undefined
	const d = dht as { mode?: unknown, state?: unknown, contacts?: unknown, published?: unknown, verified?: unknown }
	const n = (v: unknown) => typeof v === "number" ? v : 0
	const value = d.mode === "server" ? "center.tile.dhtServer" : "center.tile.dhtClient"
	const verify = typeof d.verified === "number"
	const params = { contacts: n(verify ? d.verified : d.contacts), published: n(d.published) }
	if (d.state === "ready") return { value, hint: verify ? "center.tile.dhtReadyVerify" : "center.tile.dhtReady", params }
	if (d.state === "alone") return { value, hint: verify ? "center.tile.dhtAloneVerify" : "center.tile.dhtAlone", params, level: "warning" }
	return { value, hint: "center.tile.dhtStarting", params }
}
