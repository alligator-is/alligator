/**
 * Invitations `ali1…` in the app (SPEC 2, 11.1; PLANUNG 68.6, step 4c.8), the pure parts: what the dialog
 * "Jemanden einladen" sends to `admin.invites.create`, the list of `admin.invites.ls` in plain terms, the waiting
 * redemptions of `admin.invites.pending` (live), links and the reasons an acceptance failed. The node keeps
 * the invitations; the app never sees a code after creating (only the text it shows once).
 */
import type { AppError } from "../core/identities.ts"
import { peerFromHex, peerToHex } from "./token-view.ts"

/** Link form of the command and the app (EL8). */
export const LINK_PREFIX = "alligator://invite/"
/** How long the inviting node waits for a person (SPEC 2: at most 110 s). */
export const CONFIRM_WINDOW_MS = 110_000

/** Validity of an invitation to choose (PLANUNG 68.6: 15 min, 1 h, 24 h, 7 days), in seconds. */
export const EXPIRY_CHOICES = [900, 3600, 86_400, 604_800] as const
/** Validity of the token from an invitation (`validS`, 1 h to 90 days), in seconds. */
export const VALID_CHOICES = [86_400, 604_800, 2_592_000, 7_776_000] as const
/** Uses of one invitation (EL5: 1 to 100). */
export const USES_MAX = 100

/** `invite` of `node.json` from `admin.config.get` (SPEC 11.4); null: invitations off. */
export type InviteConfig = { groups: string[], confirm: boolean } | null

/** The form of the dialog "Jemanden einladen". */
export type InviteForm = {
	groups: string[]
	uses: number
	expiresS: number
	validS: number
	mutual: boolean
	/** An own device (EL23): sets `mutual`, `net` and `anywhere` at the node. */
	device: boolean
	/** The app key in the invitation (for a new node that joins the network). */
	net: boolean
	anywhere: boolean
	label: string
}

/** A new form: one use, 24 h, 90 days. */
export function defaultForm(config: InviteConfig, device = false): InviteForm {
	return {
		groups: device ? [...(config?.groups ?? [])].slice(0, 4) : config?.groups.length === 1 ? [config.groups[0]!] : [],
		uses: 1, expiresS: device ? 900 : 86_400, validS: 7_776_000,
		mutual: false, device, net: false, anywhere: false, label: "",
	}
}

/** Why these groups can't be given (a text key), or undefined: 1 to 4 from `invite.groups` of the node. */
export function groupsProblem(groups: string[], config: InviteConfig): string | undefined {
	if (!config) return "inv.problem.off"
	if (groups.length === 0) return "inv.problem.noGroup"
	if (groups.length > 4) return "inv.problem.tooManyGroups"
	return groups.some((g) => !config.groups.includes(g)) ? "inv.problem.groupScope" : undefined
}

/** Why the form can't be sent yet (a text key), or undefined. */
export function formProblem(form: InviteForm, config: InviteConfig): string | undefined {
	const groups = groupsProblem(form.groups, config)
	if (groups) return groups
	if (!Number.isInteger(form.uses) || form.uses < 1 || form.uses > USES_MAX) return "inv.problem.usesRange"
	if (new TextEncoder().encode(form.label).length > 64) return "inv.problem.labelLong"
	return undefined
}

/** The argument of `admin.invites.create` (`invite-create`, SPEC Anhang C): only what differs from the node's
 * defaults. `confirm` never: whether every redemption is asked is the node's setting (`invite.confirm`).
 */
export function createArg(form: InviteForm): Record<string, unknown> {
	const arg: Record<string, unknown> = { groups: form.groups, uses: form.uses, expiresS: form.expiresS, validS: form.validS }
	if (form.device) arg.device = true
	else {
		if (form.mutual) arg.mutual = true
		if (form.net) arg.net = true
		if (form.anywhere) arg.anywhere = true
	}
	if (form.label.trim()) arg.label = form.label.trim()
	return arg
}

/** Result of `admin.invites.create`. */
/** `omitted`: addresses that did not fit into the text (since SPEC 0.127, older nodes name none). */
export type Created = { id: string, text: string, expires: number, omitted?: string[] }

/** The link of an invitation text (EL8). */
export function inviteLink(text: string): string {
	return LINK_PREFIX + text.trim()
}

/**
 * What goes into the QR code: the link in upper case, so all of it fits the alphanumeric mode (`:` and `/`
 * belong to it; reading ignores the case, PLANUNG IV3).
 */
export function qrText(text: string): string {
	return inviteLink(text).toUpperCase()
}

/** Whether a pasted text looks like an invitation or its link (the node checks it strictly). */
export function looksLikeInvite(text: string): boolean {
	const t = text.trim()
	if (!t) return false
	const inner = t.includes("://") ? (t.includes("#") ? t.slice(t.indexOf("#") + 1) : /^https?:/i.test(t) ? "" : t.slice(t.lastIndexOf("/") + 1)) : t
	return /^ali1[a-z2-7]+$/i.test(inner.replace(/\s+/g, ""))
}

/** Remaining time as "mm:ss", or "h:mm:ss" from one hour on; "0:00" when over. */
export function countdown(ms: number): string {
	const s = Math.max(0, Math.ceil(ms / 1000))
	const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
	const two = (n: number) => String(n).padStart(2, "0")
	return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${m}:${two(sec)}`
}

/** One redemption in `admin.invites.ls` (the Rust part gives bytes under `peer` as peer ID text). */
export type Redemption = {
	peer: string, time: number, until: number
	/** Its own groups, once they were changed (`admin.invites.regroup`, since SPEC 0.211). */
	groups?: string[]
}
/** One invitation of `admin.invites.ls` (`invite-info`, SPEC Anhang C). */
export type InviteInfo = {
	id: string, groups: string[], uses: number, expires: number, "valid-s": number, flags: number, anywhere: boolean,
	label: string | null, created: number, redeemed: Redemption[],
}
/** Flag bits (SPEC 2). */
export const FLAG_CONFIRM = 1, FLAG_MUTUAL = 2, FLAG_DEVICE = 4

/** An invitation in plain terms: open (can still be redeemed), used up, or expired; and its redemptions. */
export type InviteRow = {
	info: InviteInfo
	state: "open" | "used" | "expired"
	/** Redemptions whose token still holds (until in the future), soonest end first. */
	active: Redemption[]
	confirm: boolean
	mutual: boolean
	device: boolean
}

/** The list as rows: open ones first (soonest end first), then the rest, newest first. */
export function inviteRows(list: InviteInfo[], nowS: number): InviteRow[] {
	const rows = list.map((info): InviteRow => ({
		info,
		state: info.expires <= nowS ? "expired" : info.uses === 0 ? "used" : "open",
		active: info.redeemed.filter((r) => r.until > nowS).sort((a, b) => a.until - b.until),
		confirm: (info.flags & FLAG_CONFIRM) !== 0,
		mutual: (info.flags & FLAG_MUTUAL) !== 0,
		device: (info.flags & FLAG_DEVICE) !== 0,
	}))
	const open = rows.filter((r) => r.state === "open").sort((a, b) => a.info.expires - b.info.expires)
	const rest = rows.filter((r) => r.state !== "open").sort((a, b) => b.info.created - a.info.created)
	return [...open, ...rest]
}

/** Whether `admin.invites.remove` is allowed: no redemption with a token that still holds (else revoke). */
export function removable(row: InviteRow): boolean {
	return row.active.length === 0
}

/** Whether `admin.invites.close` makes sense: others could still redeem it, and somebody already has (else delete it). */
export function closable(row: InviteRow): boolean {
	return row.state === "open" && row.active.length > 0
}

/** The groups of a redemption: its own, or those of the invitation. */
export function redemptionGroups(info: InviteInfo, r: Redemption): string[] {
	return r.groups ?? info.groups
}

/** Whether a group is taken away: then the node revokes the tokens so far and closes the invitation (SPEC 2). */
export function groupsTaken(before: string[], after: string[]): boolean {
	return before.some((g) => !after.includes(g))
}

/** Arguments of `admin.invites.accept` (SPEC 11.1); a node before SPEC 0.162 knows only the first two. */
export function acceptArgs(text: string, back: string[], device: boolean): unknown[] {
	return device ? [text, null, true] : back.length ? [text, back] : [text]
}

/**
 * Whether a node refused only the third argument because it is older than SPEC 0.162. It takes an own
 * device without being told that the person has confirmed it; here they have.
 */
export function olderAccept(e: unknown): boolean {
	const err = e as AppError | undefined
	return err?.code === "callFailed" && String(err.params?.code) === "400" && ["args[1]: type", "args[2]: unknown"].includes(String(err.params?.text))
}

/** A waiting redemption of `admin.invites.pending` (`invite-pending`; peer as text, times in ms). */
export type Pending = { id: string, peer: string, label: string | null, groups: string[], since: number, end?: number }

const key = (p: { id: string, peer: string }) => `${p.id}/${p.peer}`

/** The waiting list after one item of the live stream: a new one is added, one with `end` leaves. */
export function pendingNext(list: Pending[], item: Pending): Pending[] {
	const rest = list.filter((p) => key(p) !== key(item))
	return item.end !== undefined ? rest : [...rest, item].sort((a, b) => a.since - b.since)
}

/** How long a person still has to decide (the node waits at most 110 s). */
export function pendingLeft(p: Pending, now: number): number {
	return Math.max(0, p.since + CONFIRM_WINDOW_MS - now)
}

/** Result of `admin.invites.accept` (`invites-accept-result`; peer as text, root and ref as `hex:…`). */
export type AcceptResult = { peer: string, root: string, ref: string, back: boolean, device: boolean }

/** An invitation read before it is redeemed (Rust part, `invite_inspect`). */
export type InviteInspect = {
	peer: string, profile: "pq" | "classic", addrs: string[], expires: number,
	confirm: boolean, mutual: boolean, device: boolean, net: boolean,
}
/** IPv4 addresses that are not public (SPEC 2): unspecified, private, loopback, link-local, from 224 on. */
const IP4_LOCAL = /^(0|10|127|192\.168|172\.(1[6-9]|2\d|3[01])|169\.254|22[4-9]|2[3-5]\d)\./
/** The same for IPv6: `::`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`. */
const IP6_LOCAL = /^(::1?$|f[cdf][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i
const DNS_LOCAL = /^(.*\.)?(localhost|local)$/i

/**
 * Whether a multiaddr (text) has the scope `public` (SPEC 2), decided by its first part: other devices
 * may reach it from outside. The nodes decide the same way (`addr_scope`).
 */
export function isPublicAddr(addr: string): boolean {
	const [, kind = "", host = ""] = addr.split("/")
	if (kind === "ip4") return !IP4_LOCAL.test(host)
	if (kind === "ip6") return host.startsWith("::ffff:") ? !IP4_LOCAL.test(host.slice(7)) : !IP6_LOCAL.test(host)
	if (kind.startsWith("dns")) return !DNS_LOCAL.test(host)
	return kind === "alg-relay"
}

/**
 * The warning about addresses that did not fit into a new invitation (SPEC 2, PLANUNG RF19, RF20), as
 * text keys: what is missing, what that means, what helps. Empty as long as the other device gets
 * through with what is in it: over a relay, or directly if the node has no relay. With only addresses of
 * the own network or computer in it, it does not, if the node has a public one.
 */
export function omittedWarning(omitted: string[] | undefined, inv: Pick<InviteInspect, "addrs" | "device" | "net">): string[] {
	const isRelay = (a: string) => a.includes("/alg-relay/")
	const relay = !inv.addrs.some(isRelay) && !!omitted?.some(isRelay)
	const none = inv.addrs.length === 0
	if (!omitted?.length) return []
	if (!relay && !none) {
		const reached = inv.addrs.some((a) => isRelay(a) || isPublicAddr(a))
		return !reached && omitted.some(isPublicAddr) ? ["inv.omitted.public", "inv.omitted.local", "inv.omitted.announce"] : []
	}
	return [
		relay ? "inv.omitted.relay" : "inv.omitted.direct",
		none ? "inv.omitted.none" : "inv.omitted.router",
		inv.net && !inv.device ? "inv.omitted.net" : "inv.omitted.shorter",
	]
}
/** What the token from an invitation allows the node (Rust part, `held_info`). */
export type HeldInfo = { root: string, groups: string[], expiresMs: number | null, anywhere: boolean }

/**
 * Why accepting failed, in plain terms (a text key with parameters), from the error of
 * `admin.invites.accept` (SPEC 11.1); undefined for other errors (shown as they are).
 */
export function acceptProblem(e: unknown): { key: string, params?: Record<string, string> } | undefined {
	const err = e as AppError
	if (typeof err !== "object" || err === null || err.code !== "callFailed") return undefined
	const code = String(err.params?.code ?? "")
	const text = String(err.params?.text ?? "")
	if (code === "403") return { key: "accept.refused" }
	if (code === "429") return { key: "accept.tooMany" }
	if (code === "404") return { key: "accept.notInviting" }
	if (code === "503") {
		// the last three: what the relay said (SPEC 12.3)
		const known: Record<string, string> = {
			"node cannot dial": "accept.cannotDial", "relay lets no guests through": "accept.relayGuests",
			"relay busy": "accept.relayBusy", "peer not at the relay": "accept.relayAbsent",
		}
		return { key: known[text] ?? "accept.unreachable" }
	}
	if (text.includes("another network")) return { key: "accept.otherNetwork" }
	if (text.includes("invitations are off")) return { key: "accept.needsInvite" }
	const scope = /back-groups\[(\d+)\]: scope/.exec(text)
	if (scope) return { key: "accept.backScope" }
	if (code === "400") return { key: "accept.bad", params: { text } }
	if (code === "500") return { key: "accept.badAnswer", params: { text } }
	return undefined
}

/** `invite` for `node.json` (SPEC 11.4): 1 to 16 group names, sorted, without duplicates. */
export function inviteConfig(groups: string[]): { groups: string[] } {
	return { groups: [...new Set(groups.map((g) => g.trim()).filter(Boolean))].sort().slice(0, 16) }
}

/** A peer ID from a result as text form (`peer` keys come as text, other bytes as `hex:…`). */
export function peerText(peer: string): string {
	return peer.startsWith("hex:") ? peerFromHex(peer) : peer
}

/** A peer ID from a result as bytes argument (`hex:…`) for `admin.invites.confirm` and `.revoke`. */
export function peerArg(peer: string): string {
	return peer.startsWith("hex:") ? peer : peerToHex(peer) ?? peer
}
