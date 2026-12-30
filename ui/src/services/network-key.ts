/**
 * The network key in the app (SPEC 2.6, 11.1; PLANUNG GS.7), the pure parts: what `admin.key.status` says
 * in plain terms, the own devices of `admin.invites.devices`, and what goes to `admin.key.renew`. The node
 * renews the key and keeps it; the app never sees one.
 */
import type { AppError } from "../core/identities.ts"
import { peerArg, peerText } from "./invitations.ts"
import { peerToHex } from "./token-view.ts"

/** Who renews the key of the network (SPEC 2.6). */
export type KeyRole = "leads" | "follows" | "right" | "alone"
/** Somebody excluded; without a peer ID if another node did it: the network passes on only a hash. */
export type KeyPeer = { peer: string | null, time: number }
/** `admin-key-status` (SPEC Anhang C); all times in ms. */
export type KeyStatus = {
	role: KeyRole, since: number, next: number | null, old: number | null,
	out: KeyPeer[], waiting: { peer: string, time: number }[], renews: number | null,
	/** The time of the last renewal if a clock is wrong: until then no other one is possible (since SPEC 0.164). */
	future?: number,
}

/** One line about the key: a text key with a time. */
export type KeyLine = { text: string, time?: number }

/** What applies now and next, for a person: at most four lines. */
export function keyLines(s: KeyStatus): KeyLine[] {
	const lines: KeyLine[] = [s.since === 0 ? { text: "netkey.first" } : { text: "netkey.since", time: s.since }]
	if (s.next !== null) lines.push({ text: "netkey.next", time: s.next })
	if (s.old !== null) lines.push({ text: "netkey.old", time: s.old })
	if (s.future !== undefined) lines.push({ text: "netkey.future", time: s.future })
	return lines
}

/** The excluded ones this node knows by name, and how many others. */
export function excluded(s: KeyStatus): { known: { peer: string, time: number }[], others: number } {
	const known = s.out.flatMap((x) => x.peer === null ? [] : [{ peer: peerText(x.peer), time: x.time }])
	return { known, others: s.out.length - known.length }
}

/** Whether a typed text is a peer ID: 34 bytes, in the profile `pq` 68 (SPEC 1). */
export function isPeerId(text: string): boolean {
	const n = (peerToHex(text)?.length ?? 0) - "hex:".length
	return n === 68 || n === 136
}

/** The argument of `admin.key.renew`: only what was chosen. */
export function renewArg(o: { fast?: boolean, later?: boolean, out?: string[], back?: string[] }): Record<string, unknown> {
	const arg: Record<string, unknown> = {}
	if (o.fast) arg.fast = true
	if (o.later) arg.later = true
	if (o.out?.length) arg.out = o.out.map(peerArg)
	if (o.back?.length) arg.back = o.back.map(peerArg)
	return arg
}

/**
 * The answer of `admin.key.renew`: from when the new key applies, and which other devices of somebody excluded are still in
 * the network. A node from before SPEC 0.164 names none.
 */
export function renewed(r: unknown): { from: number | null, also: string[] } {
	const { from, also } = r as { from: number | null, also?: string[] }
	return { from, also: (also ?? []).map(peerText) }
}

/** One entry of `admin.invites.devices` (`invite-device-info`, SPEC Anhang C). */
export type DeviceInfo = { peer: string, lost: boolean, waiting: number }

/** Whether a node refused `admin.invites.lost` only because it has heard of it already. */
export function alreadyLost(e: unknown): boolean {
	const err = e as AppError | undefined
	return err?.code === "callFailed" && err.params?.text === "device already lost"
}
