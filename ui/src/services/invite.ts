/**
 * The area "Access" in plain terms (pure, for the views and tests): who may do what from the tokens this
 * app issued, the methods one can grant, and an invitation as one text to copy: connection code (ticket),
 * permission (token) and app key. The text is only an aid of the app until the invitations of phase 4c;
 * each part is the existing form (`alg1…`, `alt1…`), the app key follows `key:` in base64url.
 */
import type { IssuedEntry, MethodInfo } from "../core/identities.ts"

const DAY = 86_400_000

/** One row of "who may do what". */
export type AccessRow = { entry: IssuedEntry, state: "valid" | "expired" | "revoked", daysLeft: number }

/** The issued tokens as rows: valid ones first (soonest ending first), then expired and revoked, newest first. */
export function accessRows(entries: IssuedEntry[], now: number): AccessRow[] {
	const rows = entries.map((entry): AccessRow => ({
		entry,
		state: entry.revokedMs !== undefined ? "revoked" : entry.expiresMs <= now ? "expired" : "valid",
		daysLeft: Math.max(0, Math.ceil((entry.expiresMs - now) / DAY)),
	}))
	const valid = rows.filter((r) => r.state === "valid").sort((a, b) => a.entry.expiresMs - b.entry.expiresMs)
	const rest = rows.filter((r) => r.state !== "valid").sort((a, b) => b.entry.issuedMs - a.entry.issuedMs)
	return [...valid, ...rest]
}

/** Methods one grants to others: the node's own `admin.*` and `node.*` and the protocol's `$…` are left out. */
export function grantable(methods: MethodInfo[] | undefined): string[] {
	return [...new Set((methods ?? []).map((m) => m.name).filter((n) => !n.startsWith("$") && !n.startsWith("admin.") && !n.startsWith("node.")))].sort()
}

/** Durations to choose, in days. */
export const DURATIONS = [1, 7, 30, 90] as const

const b64url = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
const fromB64url = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)))

/** The invitation as one line of words. */
export function invitationText(parts: { ticket: string, token: string, appKey: string }): string {
	return [parts.ticket.trim(), parts.token.trim(), `key:${b64url(parts.appKey)}`].join(" ")
}

/** What a pasted text holds: a ticket, tokens and the app key (each optional). */
export function parseInvitation(text: string): { ticket?: string, tokens: string[], appKey?: string } {
	const out: { ticket?: string, tokens: string[], appKey?: string } = { tokens: [] }
	for (const w of text.split(/\s+/).filter(Boolean)) {
		const l = w.toLowerCase()
		if (l.startsWith("alg1")) out.ticket = w
		else if (l.startsWith("alt1")) out.tokens.push(w)
		else if (w.startsWith("key:")) {
			try { out.appKey = fromB64url(w.slice(4)) } catch { /* not ours */ }
		}
	}
	return out
}

/** Settings key: holder peer ID → "person" or "node", as chosen when inviting (nothing secret). */
export const KINDS_KEY = "access.kinds"

/**
 * Whether a holder is a person (their device) or a node of the network: as chosen when inviting, else a
 * node when it is one of the nodes known here. Technically both are a peer ID (a key).
 */
export function holderKind(holder: string, kinds: Record<string, "person" | "node">, nodePeers: string[]): "person" | "node" {
	return kinds[holder] ?? (nodePeers.includes(holder) ? "node" : "person")
}
