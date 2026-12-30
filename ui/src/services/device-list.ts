/**
 * "Who may do what" by device (PLANUNG OF3): every peer ID stands there once, with all its rights the app knows of,
 * from invitations of the connected nodes and from permissions this app signed. Pure functions for the view and the
 * tests. What the app cannot know (tokens of partners or of the command) is said in the view.
 */
import type { IssuedEntry } from "../core/identities.ts"
import { peerText, redemptionGroups, inviteRows, type InviteInfo, type Redemption } from "./invitations.ts"
import { holderKind, type AccessRow } from "./invite.ts"
import type { DeviceInfo } from "./network-key.ts"

/** What one connected node says: its invitations and its own devices (`node` is the connection). */
export type NodeGrants = { node: number, invites?: InviteInfo[] | undefined, devices?: DeviceInfo[] | undefined }

/** The rights of a device from one invitation of a node. */
export type InviteGrant = {
	node: number, info: InviteInfo, r: Redemption, groups: string[]
	/** The groups were changed for this device alone (`admin.invites.regroup`). */
	own: boolean
	/** The invitation was for an own device: its groups stay as they are. */
	device: boolean
}

export type Device = {
	peer: string
	/** `node`: one of the nodes known here. */
	kind: "device" | "node"
	/** The nodes that take it as an own device: it may do the same as they and invite others itself. */
	ownAt: number[]
	/** Reported lost at one of the nodes. */
	lost: boolean
	/** The note of the only invitation it came with, if that was for nobody else. */
	note?: string
	invites: InviteGrant[]
	signed: AccessRow[]
}

/** One connection per node, a local one first: a node connected twice would show each of its rights twice. */
export function oncePerNode<T extends { peer: string, kind: string }>(nodes: T[]): T[] {
	return [...new Set(nodes.map((n) => n.peer))].map((peer) => {
		const same = nodes.filter((n) => n.peer === peer)
		return same.find((n) => n.kind === "local") ?? same[0]!
	})
}

/** Whether a device has any right that still holds. */
export const mayAnything = (d: Device): boolean => d.ownAt.length > 0 || d.invites.length > 0 || d.signed.some((s) => s.state === "valid")

/** When the first of its rights ends, in ms. */
function firstEnd(d: Device): number {
	return Math.min(...d.invites.map((g) => g.r.until * 1000), ...d.signed.filter((s) => s.state === "valid").map((s) => s.entry.expiresMs))
}

/** The devices: others before the own nodes, whoever may still do something first, then the one whose right ends first. */
export function deviceList(nodes: NodeGrants[], signed: AccessRow[], myNodes: string[], now: number): Device[] {
	const devices = new Map<string, Device>()
	const of = (id: string): Device => {
		const peer = peerText(id)
		const d = devices.get(peer) ?? { peer, kind: holderKind(peer, myNodes), ownAt: [], lost: false, invites: [], signed: [] }
		devices.set(peer, d)
		return d
	}
	for (const { node, invites, devices: own } of nodes) {
		for (const row of inviteRows(invites ?? [], now / 1000)) {
			for (const r of row.active) {
				const d = of(r.peer)
				d.invites.push({ node, info: row.info, r, groups: redemptionGroups(row.info, r), own: r.groups !== undefined, device: row.device })
			}
		}
		for (const x of own ?? []) {
			const d = of(x.peer)
			if (x.lost) d.lost = true
			else d.ownAt.push(node)
		}
	}
	for (const s of signed) of(s.entry.holder).signed.push(s)
	for (const d of devices.values()) {
		const [only] = d.invites
		if (d.invites.length === 1 && only!.info.label && only!.info.uses === 0 && only!.info.redeemed.length === 1) d.note = only!.info.label
	}
	const rank = (d: Device) => (mayAnything(d) ? 0 : 2) + (d.kind === "node" ? 1 : 0)
	return [...devices.values()].sort((a, b) => rank(a) - rank(b) || compare(firstEnd(a), firstEnd(b)) || a.peer.localeCompare(b.peer))
}

const compare = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1)

/** What is shown at first: without the permissions that no longer hold, and without devices that may do nothing. */
export function holding(list: Device[]): Device[] {
	return list.filter(mayAnything).map((d) => ({ ...d, signed: d.signed.filter((s) => s.state === "valid") }))
}

/** How many lines `holding` leaves out: permissions that no longer hold, and lost devices without any. */
export function oldCount(list: Device[]): number {
	return list.reduce((n, d) => n + d.signed.filter((s) => s.state !== "valid").length + (d.lost && d.signed.length === 0 && !mayAnything(d) ? 1 : 0), 0)
}

/** How many other rights a device keeps when these go (an own device keeps all, `ownAt`): revoking one of several does not end the others. */
export function keeps(d: Device, gone: InviteGrant | IssuedEntry[]): number {
	const signed = d.signed.filter((s) => s.state === "valid" && !(Array.isArray(gone) && gone.includes(s.entry))).length
	return signed + d.invites.filter((g) => g !== gone).length
}

/** What a signed permission allows beside its groups: single methods, and areas like `chat.*` (`everything` for all). */
export function singles(e: IssuedEntry, everything: string): string[] {
	return [...e.rights, ...e.prefixes.map((p) => (p === "" ? everything : p + "*"))]
}

/** What a node answered, or why it did not. */
export type Answer<T> = { value: T } | { error: unknown }

/**
 * Who can let in others, unseen here, by what the nodes say of the roots they trust: `others` have some that are not
 * of this app (whoever has one of them can), `unseen` do not tell (a node elsewhere: `403`). One that has not
 * answered yet is in neither.
 */
export function otherRoots<N extends { id: number }>(nodes: N[], trusted: Map<number, Answer<{ id: string }[]>>, known: string[]): { others: { node: N, n: number }[], unseen: N[] } {
	const others: { node: N, n: number }[] = []
	const unseen: N[] = []
	for (const node of nodes) {
		const a = trusted.get(node.id)
		if (!a) continue
		if ("error" in a) { unseen.push(node); continue }
		const n = a.value.filter((r) => !known.includes(r.id)).length
		if (n > 0) others.push({ node, n })
	}
	return { others, unseen }
}
