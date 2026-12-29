/** Small pure helpers for mandates of partners (SPEC 8.13), testable without the Rust part. */
import type { MandateInfo } from "../core/identities.ts"

const DAY = 86_400_000

/** How long a mandate may hold, in days (at most a year). */
export const MANDATE_DAYS = [30, 90, 180, 365] as const
/** How long a token of a partner may hold at most, in days (never more than 30). */
export const TOKEN_DAYS = [7, 14, 30] as const

/** What a mandate allows, on one line: `shop.*, org:partner`. */
export function scopeText(m: Pick<MandateInfo, "prefixes" | "groups">): string {
	return [...m.prefixes.map((p) => p + "*"), ...m.groups].join(", ")
}

/**
 * How long a token with this mandate may hold, in days to choose from: up to `maxDays`, and not beyond the end of
 * the mandate. The last one is the longest; one that is cut short by the end of the mandate counts as a whole day.
 */
export function tokenDays(m: Pick<MandateInfo, "maxDays" | "untilMs">, now: number): number[] {
	const longest = Math.min(m.maxDays, Math.ceil((m.untilMs - now) / DAY))
	if (longest < 1) return []
	return [...[1, 7, 14, 30].filter((d) => d < longest), longest]
}
