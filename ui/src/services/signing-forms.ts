/**
 * Small pure helpers of the signing views (PLANUNG 61, step 5.3), testable without the Rust part.
 */
import type { RootInfo } from "../core/identities.ts"

/** Longest lifetime of a token in days (SPEC 8.3). */
export const MAX_TOKEN_DAYS = 90

/** Expiry in ms for a lifetime in whole days (1 to 90), else undefined. */
export function expiryFromDays(days: string, now: number): number | undefined {
	const d = Number(days.trim())
	if (!Number.isInteger(d) || d < 1 || d > MAX_TOKEN_DAYS) return undefined
	return now + d * 86_400_000
}

/** The unlocked root with this root ID (to revoke a token of it). */
export function rootFor(roots: RootInfo[], rootId: string): RootInfo | undefined {
	return roots.find((r) => r.rootId === rootId)
}

/** An SVG as `data:` URL for `<img>` (allowed by the app's CSP, no inline markup). */
export function svgDataUrl(svg: string): string {
	return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg)
}

/** `mm:ss` until a root locks itself. */
export function locksIn(seconds: number | undefined): string {
	const s = Math.max(0, seconds ?? 0)
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`
}

/** Settings key of the root file used last (a path, nothing secret): signing asks only for its passphrase. */
export const LAST_ROOT_KEY = "signing.lastRoot"
