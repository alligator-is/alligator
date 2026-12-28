/**
 * Hiding what others should not read on the screen (step 5.7, wish of the user): secrets (tokens,
 * tickets, passphrases, the app key) are always hidden until the eye shows them; IDs (peers, roots,
 * revocations) on request ("IDs verdecken"). Only the display: copying still gives the whole value.
 */

/** IDs in text: base32 (peer and root IDs, also in a ticket `alg1…`) or long hex (revocation IDs). */
export const ID_PATTERN = /\b(?:(?:alg1)?[a-z2-7]{40,}|(?:hex:)?[0-9a-f]{48,})\b/g
/** What stands for a hidden value. */
export const MASK = "••••••"

/** A text with every ID in it hidden. */
export function maskIds(text: string): string {
	return text.replace(ID_PATTERN, MASK)
}

/** Tickets, invitations and tokens as text (`alg1…`, `ali1…`, `alt1…`). */
const SECRET_TEXT = /\b(al[git]1)[a-z2-7]{16,}/gi

/** A message without the tickets, invitations and tokens in it: only which kind it was, also when IDs are shown. */
export function withoutSecrets(text: string): string {
	return text.replace(SECRET_TEXT, "$1…")
}

/** A value for display with its IDs hidden (strings in lists and maps too). */
export function maskIdsIn(v: unknown): unknown {
	if (typeof v === "string") return maskIds(v)
	if (Array.isArray(v)) return v.map(maskIdsIn)
	if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, maskIdsIn(x)]))
	return v
}

/** Whether a whole value is an ID. */
export function isId(text: string): boolean {
	return new RegExp(`^(?:${ID_PATTERN.source})$`).test(text)
}

/** A secret for display: dots, and how long it is (no part of it). */
export function maskSecret(text: string): string {
	return text ? `${MASK} (${text.length})` : ""
}

/**
 * Ranges in a text to hide in an editor: the value of each secret key (`"appKey": "…"`), and with
 * `ids` every ID. Offsets into the text, sorted, without overlaps.
 */
export function secretRanges(text: string, keys: string[], ids: boolean): { start: number, end: number }[] {
	const out: { start: number, end: number }[] = []
	for (const k of keys) {
		const re = new RegExp(`"${k}"\\s*:\\s*"([^"]*)"`, "g")
		for (const m of text.matchAll(re)) {
			if (!m[1]) continue
			const start = m.index + m[0].length - 1 - m[1].length
			out.push({ start, end: start + m[1].length })
		}
	}
	if (ids) for (const m of text.matchAll(ID_PATTERN)) out.push({ start: m.index, end: m.index + m[0].length })
	out.sort((a, b) => a.start - b.start)
	return out.filter((r, i) => i === 0 || r.start >= out[i - 1]!.end)
}
