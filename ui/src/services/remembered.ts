/**
 * Connections the user made by hand (form "Connect a device"), kept in the settings and made again when
 * the app starts, so the charts and figures are there without connecting anew. Nodes started by the app
 * are connected by themselves and are not kept here. The targets hold what the form holds anyway (app
 * key, permissions as text or file paths); never a private key.
 */
import type { ConnectionInfo, TargetInput } from "../core/identities.ts"

export const REMEMBERED_KEY = "nodes.remembered"

export type Remembered = { target: TargetInput, peer: string }

const sameTarget = (a: Remembered, peer: string, kind: string) => a.peer === peer && a.target.kind === kind

/** The list with this connection kept (a former entry for the same peer and kind replaced). */
export function remember(list: Remembered[], target: TargetInput, peer: string): Remembered[] {
	return [...list.filter((r) => !sameTarget(r, peer, target.kind)), { target, peer }]
}

/** The list without the connection the user closed. */
export function forget(list: Remembered[], conn: Pick<ConnectionInfo, "peer" | "kind">): Remembered[] {
	return list.filter((r) => !sameTarget(r, conn.peer, conn.kind))
}

/** Kept connections that are not open now (same peer and kind). */
export function missing(list: Remembered[], open: Pick<ConnectionInfo, "peer" | "kind">[]): Remembered[] {
	return list.filter((r) => !open.some((c) => sameTarget(r, c.peer, c.kind)))
}
