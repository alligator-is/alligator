/**
 * The area "Access" in plain terms (pure, for the views and tests): who may do what from the tokens this
 * app issued, the methods one can grant, and an invitation as one text to copy: connection code (ticket),
 * permission (token) and app key. The text is only an aid of the app until the invitations of phase 4c;
 * each part is the existing form (`alg1…`, `alt1…`), the app key follows `key:` in base32 (RFC 4648, lower case,
 * no padding). So the whole text may be written in upper case and fits the alphanumeric mode of a QR code.
 */
import type { IssuedEntry, MethodInfo } from "../core/identities.ts"
import { endsSoon, isReplaced, ofPartner } from "./renew.ts"

const DAY = 86_400_000

/**
 * One row of "who may do what". `replaced`: the holder has a later one that allows at least the same. `renew`: it ends
 * soon or no longer holds, and nothing has replaced it: "button", or "partner" if that needs the mandate again.
 */
export type AccessRow = { entry: IssuedEntry, state: "valid" | "expired" | "revoked", daysLeft: number, replaced: boolean, renew?: "button" | "partner" }

/** The issued tokens as rows: valid ones first (soonest ending first), then expired and revoked, newest first. */
export function accessRows(entries: IssuedEntry[], now: number): AccessRow[] {
	const rows = entries.map((entry): AccessRow => {
		const state = entry.revokedMs !== undefined ? "revoked" : entry.expiresMs <= now ? "expired" : "valid"
		const replaced = isReplaced(entry, entries)
		const due = state === "valid" ? endsSoon(entry, entries, now) : !replaced
		return {
			entry, state, daysLeft: Math.max(0, Math.ceil((entry.expiresMs - now) / DAY)), replaced,
			...(due ? { renew: ofPartner(entry) ? "partner" as const : "button" as const } : {}),
		}
	})
	const valid = rows.filter((r) => r.state === "valid").sort((a, b) => a.entry.expiresMs - b.entry.expiresMs)
	const rest = rows.filter((r) => r.state !== "valid").sort((a, b) => b.entry.issuedMs - a.entry.issuedMs)
	return [...valid, ...rest]
}

/** Methods one grants to others: the node's own `admin.*` and `node.*` and the protocol's `$…` are left out. */
export function grantable(methods: MethodInfo[] | undefined): string[] {
	return [...new Set((methods ?? []).map((m) => m.name).filter((n) => !n.startsWith("$") && !n.startsWith("admin.") && !n.startsWith("node.")))].sort()
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567"
/** Base32 of the UTF-8 bytes (RFC 4648, lower case, no padding). */
export function base32(s: string): string {
	let out = "", acc = 0, bits = 0
	for (const b of new TextEncoder().encode(s)) {
		acc = (acc << 8) | b; bits += 8
		while (bits >= 5) { out += B32[(acc >>> (bits - 5)) & 31]; bits -= 5 }
	}
	if (bits > 0) out += B32[(acc << (5 - bits)) & 31]
	return out
}
/** The text back from base32 (either case); throws on a foreign character. */
export function fromBase32(s: string): string {
	const bytes: number[] = []
	let acc = 0, bits = 0
	for (const c of s.toLowerCase()) {
		const v = B32.indexOf(c)
		if (v < 0) throw new Error("base32")
		acc = ((acc << 5) | v) & 0xffff; bits += 5
		if (bits >= 8) { bytes.push((acc >>> (bits - 8)) & 255); bits -= 8 }
	}
	return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes))
}

/** The invitation as one line of words. */
export function invitationText(parts: { ticket: string, token: string, appKey: string }): string {
	return [parts.ticket.trim(), parts.token.trim(), `key:${base32(parts.appKey)}`].join(" ")
}

/** What a pasted text holds: a ticket, tokens and the app key (each optional). */
export function parseInvitation(text: string): { ticket?: string, tokens: string[], appKey?: string } {
	const out: { ticket?: string, tokens: string[], appKey?: string } = { tokens: [] }
	for (const w of text.split(/\s+/).filter(Boolean)) {
		// a scanned QR code gives the text in upper case; tickets and tokens are lower case
		const l = w.toLowerCase()
		if (l.startsWith("alg1")) out.ticket = l
		else if (l.startsWith("alt1")) out.tokens.push(l)
		else if (l.startsWith("key:")) {
			try { out.appKey = fromBase32(l.slice(4)) } catch { /* not ours */ }
		}
	}
	return out
}

/**
 * Where a holder is listed: under "my nodes" when it is one of the nodes known here, else under "other
 * devices". Technically both are a peer ID (a key); nothing has to be chosen for it.
 */
export function holderKind(holder: string, nodePeers: string[]): "device" | "node" {
	return nodePeers.includes(holder) ? "node" : "device"
}

/**
 * Addresses a started node reports (`host:port`, `[v6]:port`) as multiaddrs for its ticket; given
 * multiaddrs stay; unspecified hosts (0.0.0.0, ::) are left out: nobody can dial them.
 */
export function ticketAddrs(addresses: string[]): string[] {
	const out: string[] = []
	for (const a of addresses.map((x) => x.trim()).filter(Boolean)) {
		const m = a.startsWith("/") ? null : /^\[([^\]]+)\]:(\d+)$/.exec(a) ?? /^([^:]+):(\d+)$/.exec(a)
		const ma = a.startsWith("/") ? a
			: !m ? undefined
				: a.startsWith("[") ? `/ip6/${m[1]}/tcp/${m[2]}`
					: /^\d+\.\d+\.\d+\.\d+$/.test(m[1]!) ? `/ip4/${m[1]}/tcp/${m[2]}` : `/dns/${m[1]}/tcp/${m[2]}`
		if (ma && !/^\/ip4\/0\.0\.0\.0\/|^\/ip6\/::\//.test(ma) && !out.includes(ma)) out.push(ma)
	}
	return out
}
