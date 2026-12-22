/**
 * A permission (Biscuit token, SPEC 8) in plain terms for "Check permission": who holds it, what it
 * allows, until when, and what the attenuation blocks restrict, read from the canonical Datalog text of
 * its blocks (one fact or check per line). Lines it does not know stay as they are ("other").
 */
import type { TokenBlockInfo } from "../core/identities.ts"
import { hexToBytes } from "./bytes.ts"

/** One restriction an attenuation block adds. */
export type Restriction =
	| { kind: "methods", methods: string[] }
	| { kind: "until", ms: number }
	| { kind: "nodes", peers: string[] }
	| { kind: "other", text: string }

export type TokenView = {
	/** Peer ID in text form (`b…`), undefined if the authority block names none. */
	holder?: string
	rights: string[]
	prefixes: string[]
	groups: string[]
	/** End of validity from the authority block. */
	untilMs?: number
	/** Lines of the authority block not shown above. */
	other: string[]
	/** Per attenuation block (in order) what it restricts. */
	restrictions: Restriction[][]
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567"

/** Peer ID text form (SPEC 1): multibase `b` + base32 lower case without padding. */
export function peerFromHex(hex: string): string {
	let out = "b", acc = 0, bits = 0
	for (const byte of hexToBytes(hex)) {
		acc = (acc << 8) | byte
		bits += 8
		while (bits >= 5) { out += B32[(acc >>> (bits - 5)) & 31]; bits -= 5 }
	}
	if (bits > 0) out += B32[(acc << (5 - bits)) & 31]
	return out
}

/** Bytes of a peer ID text form (`b` + base32) as `hex:…`, for a bytes argument; undefined if it is none. */
export function peerToHex(text: string): string | undefined {
	const t = text.trim()
	if (!t.startsWith("b") || t.length < 2) return undefined
	let out = "", acc = 0, bits = 0
	for (const c of t.slice(1)) {
		const v = B32.indexOf(c)
		if (v < 0) return undefined
		acc = ((acc << 5) | v) & 0xffff
		bits += 5
		if (bits >= 8) { out += ((acc >>> (bits - 8)) & 255).toString(16).padStart(2, "0"); bits -= 8 }
	}
	return "hex:" + out
}

const strings = (text: string) => [...text.matchAll(/"([^"]*)"/g)].map((m) => m[1]!)
const hexes = (text: string) => [...text.matchAll(/hex:([0-9a-fA-F]+)/g)].map((m) => m[1]!)
const date = (text: string) => { const m = /\$t\s*<=?\s*(\d{4}-\d\d-\d\dT[\d:]+Z)/.exec(text); return m ? Date.parse(m[1]!) : undefined }

/** The Datalog lines of a block: one statement each, without the trailing `;`, comments and blanks dropped. */
function lines(code: string): string[] {
	return code.split(";").map((l) => l.replace(/\/\/.*$/gm, "").replace(/\s+/g, " ").trim()).filter(Boolean)
}

/** What an attenuation line restricts. */
export function restriction(line: string): Restriction {
	// as the app and the command write it (SPEC 8.6): method("a") or method($m), $m.starts_with("x.")
	if (/^check if method\(/.test(line) && !line.includes(".contains(")) {
		const alts = line.slice("check if ".length).split(/ or /)
		const methods = alts.map((alt) => {
			const prefix = /^method\(\$m\), \$m\.starts_with\("([^"]*)"\)$/.exec(alt.trim())
			if (prefix) return `${prefix[1]}*`
			const one = /^method\("([^"]*)"\)$/.exec(alt.trim())
			return one ? one[1]! : undefined
		})
		if (methods.every((m) => m !== undefined)) return { kind: "methods", methods: methods as string[] }
	}
	if (/^check if method\(\$m\)/.test(line) && /\.contains\(\$m\)/.test(line)) return { kind: "methods", methods: strings(line) }
	if (/^check if method\(\$m\), \$m == "/.test(line)) return { kind: "methods", methods: strings(line) }
	if (/^check if time\(\$t\)/.test(line)) { const ms = date(line); if (ms !== undefined) return { kind: "until", ms } }
	if (/^check if node\(\$n\)/.test(line)) return { kind: "nodes", peers: hexes(line).map(peerFromHex) }
	return { kind: "other", text: line + ";" }
}

export function tokenView(blocks: TokenBlockInfo[]): TokenView {
	const view: TokenView = { rights: [], prefixes: [], groups: [], other: [], restrictions: [] }
	for (const b of blocks) {
		if (b.kind !== "authority") {
			view.restrictions.push(lines(b.code).map(restriction))
			continue
		}
		for (const l of lines(b.code)) {
			const s = strings(l)
			if (l.startsWith("holder(") && hexes(l)[0]) view.holder = peerFromHex(hexes(l)[0]!)
			else if (l.startsWith("right(")) view.rights.push(...s)
			else if (l.startsWith("right_prefix(")) view.prefixes.push(...s)
			else if (l.startsWith("group(")) view.groups.push(...s)
			else if (/^check if time\(\$t\)/.test(l) && date(l) !== undefined) view.untilMs = date(l)
			else view.other.push(l + ";")
		}
	}
	return view
}

/** Until when it holds at all: the earliest end of the authority and the attenuations. */
export function effectiveUntil(view: TokenView): number | undefined {
	const ends = [view.untilMs, ...view.restrictions.flat().map((r) => r.kind === "until" ? r.ms : undefined)].filter((x): x is number => x !== undefined)
	return ends.length ? Math.min(...ends) : undefined
}

/** The methods it is narrowed to by attenuations (all lists must hold), undefined if not narrowed. */
export function narrowedTo(view: TokenView): string[] | undefined {
	const lists = view.restrictions.flat().filter((r): r is { kind: "methods", methods: string[] } => r.kind === "methods").map((r) => r.methods)
	if (lists.length === 0) return undefined
	return lists.reduce((a, b) => a.filter((m) => b.includes(m)))
}

export type TokenState = "valid" | "expired" | "sealInvalid" | "sealMissing"

/** The overall state for the banner. */
export function tokenState(seal: "valid" | "invalid" | "missing" | "none", until: number | undefined, now: number): TokenState {
	if (seal === "invalid") return "sealInvalid"
	if (seal === "missing") return "sealMissing"
	return until !== undefined && until <= now ? "expired" : "valid"
}
