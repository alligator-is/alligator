/**
 * Connections the user made by hand (form "Connect a device"), made again when the app starts, so the
 * charts and figures are there without connecting anew. Nodes started by the app are connected by
 * themselves and are not kept. The Rust part keeps the targets with their tickets, permissions and app
 * keys, in a file only this user can read; the web part knows peer and kind (PLANUNG RA8).
 */
import type { ConnectionInfo, INetworkService, ISettingsService, KeptConnection, TargetInput } from "../core/identities.ts"

/** Where the web part kept the targets itself until version 0.1. */
export const OLD_KEY = "nodes.remembered"

/** Kept connections that are not open now (same peer and kind). */
export function missing(list: KeptConnection[], open: Pick<ConnectionInfo, "peer" | "kind">[]): KeptConnection[] {
	return list.filter((r) => !open.some((c) => c.peer === r.peer && c.kind === r.kind))
}

/** Hands what the web part kept itself to the Rust part, once, and forgets it here. */
export async function moveKept(network: Pick<INetworkService, "keep">, settings: Pick<ISettingsService, "get" | "set">): Promise<void> {
	const old = settings.get<{ target: TargetInput, peer: string }[]>(OLD_KEY, [])
	if (old.length === 0) return
	for (const r of old) await network.keep(r.target, r.peer)
	settings.set(OLD_KEY, [])
}

/** The part of the connect form that is kept as a draft: nothing that lets someone in. */
export function draftOf<F extends { ticket: string, appKey: string, tokens: string }>(form: F): F {
	return { ...form, ticket: "", appKey: "", tokens: "" }
}
