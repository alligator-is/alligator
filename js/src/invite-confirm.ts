/**
 * Confirmation of a redemption by a human (EL14, step 4c.5): waiting redemptions, deciding
 * and watching them.
 */

import { toHex } from "./bytes.ts";
import type { Value } from "./cbor.ts";
import type { PeerId } from "./identity.ts";
import { inviteSasText } from "./invite.ts";

// ---------------------------------------------------------------------------
// Confirmation (EL14, step 4c.5)

/** How long `$invite` waits for a human (PLANUNG IC2): ends before the rest of 120 s. */
export const INVITE_CONFIRM_MS = 110_000;

/** A redemption waiting for confirmation (`admin.invites.pending`). */
export type InvitePending = { id: string; peer: PeerId; label: string | null; groups: string[]; sas: number; since: number };

/** Waiting redemptions of a node and who watches them (hook, live streams). */
export type InviteWaiting = {
	waiting: Map<string, { p: InvitePending; decide: (ok: boolean) => void }>;
	watchers: Set<(p: InvitePending, end?: number) => void>;
	/** One change of a record at a time (redeeming, renewing), keyed by its id. */
	locks: Map<string, Promise<unknown>>;
};

/** Creates the empty state: no waiting redemptions, watchers or locks. */
export function createInviteWaiting(): InviteWaiting {
	return { waiting: new Map(), watchers: new Set(), locks: new Map() };
}

/** Runs `f` after all earlier changes of the record `id` (EL10, PLANUNG IR2). */
export function inviteLocked<T>(w: InviteWaiting, id: string, f: () => Promise<T>): Promise<T> {
	const run = (w.locks.get(id) ?? Promise.resolve()).then(f);
	const settled = run.catch(() => {});
	w.locks.set(id, settled);
	void settled.then(() => {
		if (w.locks.get(id) === settled) w.locks.delete(id);
	});
	return run;
}

const pendingKey = (id: string, peer: Uint8Array) => `${id}/${toHex(peer)}`;

/** Item of admin.invites.pending; `end` only in the live stream, when it is decided or over. */
export function invitePendingValue(p: InvitePending, end?: number): Value {
	const v: { [k: string]: Value } = { id: p.id, peer: p.peer, label: p.label, groups: p.groups, sas: inviteSasText(p.sas), since: p.since };
	if (end !== undefined) v.end = end;
	return v;
}

/** Decides a waiting redemption; `false` if none waits (admin.invites.confirm, `onInvite`). */
export function confirmInvite(w: InviteWaiting, id: string, peer: Uint8Array, ok: boolean): boolean {
	const e = w.waiting.get(pendingKey(id, peer));
	if (!e) return false;
	e.decide(ok);
	return true;
}

/** Waits for a decision on `p`, at most `ms` and while the call runs; without one it is a refusal. */
export function waitConfirm(w: InviteWaiting, p: InvitePending, ms: number, signal?: AbortSignal): Promise<boolean> {
	const key = pendingKey(p.id, p.peer);
	return new Promise<boolean>((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const decide = (ok: boolean) => {
			if (w.waiting.get(key)?.decide !== decide) return;
			clearTimeout(timer);
			w.waiting.delete(key);
			for (const f of w.watchers) f(p, Date.now());
			resolve(ok);
		};
		// a second redemption of the same peer replaces the first
		w.waiting.get(key)?.decide(false);
		w.waiting.set(key, { p, decide });
		timer = setTimeout(() => decide(false), ms);
		signal?.addEventListener("abort", () => decide(false), { once: true });
		for (const f of w.watchers) f(p);
	});
}
