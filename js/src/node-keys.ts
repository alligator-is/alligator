/**
 * The keys of a running node (SPEC 2.6): which `appKey` it uses at the moment to dial, to announce
 * itself and to search, from the ring in `renewals.key`.
 */
import { netKey } from "./mdns.ts";
import type { NetworkKeys } from "./noise.ts";
import { isExcluded, type KeyRing, type KeysNow, ringAt } from "./renewals.ts";

/** A node announces itself under both keys so long before and after a switch in the LAN (ms): clocks differ. */
export const SWITCH_CLOCK_MS = 5 * 60_000;
/** So long before the switch it also publishes under the new key (ms), so that it is found there at once. */
export const SWITCH_AHEAD_MS = 3_600_000;

/** The ring of a node and its clock (Unix time in ms). */
export type NodeKeys = { ring: KeyRing; now: () => number };

/** What the handshake needs of it. */
export const networkKeys = (k: NodeKeys): NetworkKeys => ({ now: () => keysNow(k), excluded: (peer) => isExcluded(k.ring, peer) });

export const keysNow = (k: NodeKeys): KeysNow => ringAt(k.ring, k.now());

/** The `appKey` that applies now: for dialing, searching and new invitations. */
export const activeKey = (k: NodeKeys): string => keysNow(k).active;

/**
 * Network keys (`k_net`) under which a node announces itself: the active one, for `keepMs` after a
 * switch also the one before, and from `aheadMs` before a switch also the next.
 */
export function announceKeys(k: NodeKeys, keepMs: number, aheadMs: number): Uint8Array[] {
	const now = k.now();
	const keys = [now, now + aheadMs, now - keepMs].map((t) => ringAt(k.ring, t).active);
	return [...new Set(keys)].map(netKey);
}

/**
 * Network keys under which a node looks for others where a question tells nobody anything: the
 * active one, then up to two older ones for peers that have not heard of the new one yet.
 */
export function searchKeys(k: NodeKeys, older: number): Uint8Array[] {
	const { active, accept } = keysNow(k);
	return accept.slice(accept.indexOf(active)).slice(0, 1 + older).map(netKey);
}
