/**
 * Renewing the permissions this app issued (PLANUNG OF5), as plain functions of its list: which end soon, which
 * have been replaced by a newer one, and how long the next one holds.
 */
import type { INetworkService, IssuedEntry } from "../core/identities.ts"

const DAY = 86_400_000
/** A token is shown as running out this many ms before it does. */
export const TOKEN_SOON_MS = 7 * DAY
/** Durations to choose, in days. */
export const DURATIONS = [1, 7, 30, 90] as const

/** Issued as a partner of another master key: a new one needs its mandate again. Only such a permission has prefixes. */
export const ofPartner = (e: IssuedEntry): boolean => e.partner === true || e.prefixes.length > 0

/** Does `e` allow everything that `old` allows? */
function allows(e: IssuedEntry, old: IssuedEntry): boolean {
	const under = (name: string) => e.prefixes.some((p) => name.startsWith(p))
	return old.rights.every((r) => e.rights.includes(r) || under(r)) && old.prefixes.every(under) && old.groups.every((g) => e.groups.includes(g))
}

/** Is `e` for the same holder, ends later and allows at least the same? Of another master key not: not every node trusts that one. */
function replaces(e: IssuedEntry, old: IssuedEntry): boolean {
	return e !== old && e.revokedMs === undefined && e.holder === old.holder && e.rootId === old.rootId && ofPartner(e) === ofPartner(old)
		&& (e.expiresMs > old.expiresMs || (e.expiresMs === old.expiresMs && e.issuedMs > old.issuedMs)) && allows(e, old)
}

/** Has the holder a later one that allows at least the same? Then nothing is to be done about `old`, it just ends. */
export const isReplaced = (old: IssuedEntry, all: IssuedEntry[]): boolean => all.some((e) => replaces(e, old))

/**
 * What to revoke along with `e`: the ones it has replaced and that still hold. Otherwise the holder would keep the
 * right through the last one until that ends.
 */
export function alsoRevoked(e: IssuedEntry, all: IssuedEntry[], now: number): IssuedEntry[] {
	return all.filter((old) => old.revokedMs === undefined && old.expiresMs > now && old.revocationId !== undefined && replaces(e, old))
}

/** Does it still hold, but not much longer, and nothing has replaced it? */
export function endsSoon(e: IssuedEntry, all: IssuedEntry[], now: number): boolean {
	return e.revokedMs === undefined && e.expiresMs > now && e.expiresMs - now <= TOKEN_SOON_MS && !isReplaced(e, all)
}

/** The duration to suggest for the next one: the one closest to how long the last one held. */
export function sameDuration(e: IssuedEntry): number {
	const days = (e.expiresMs - e.issuedMs) / DAY
	return DURATIONS.reduce((best, d) => Math.abs(d - days) < Math.abs(best - days) ? d : best)
}

/** What it allows, in a line: methods, areas like `chat.*` (`everything` for all of them) and groups. */
export function allowsText(e: IssuedEntry, everything: string, group: (name: string) => string): string {
	return [...e.rights, ...e.prefixes.map((p) => p === "" ? everything : p + "*"), ...e.groups.map(group)].join(", ") || "–"
}

/** What is offered, and behind it what the last permission allows besides: nothing is signed that is not shown. */
export const withOwn = (offered: string[], own: string[]): string[] => [...new Set([...offered, ...own])]

/**
 * Gives a node a permission it holds itself, for its calls to others. If the node does not trust the master key, it
 * has to be told which one it is.
 */
export async function handOver(network: Pick<INetworkService, "admin">, node: number, token: string, rootId: string, quiet = false): Promise<void> {
	const trusted = await network.admin(node, "roots.ls", [], quiet) as string[]
	await network.admin(node, "tokens.put", trusted.includes(rootId) ? [token] : [token, rootId], quiet)
}
