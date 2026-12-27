/**
 * Noticing a network change (PLANUNG VM14, step 4f.7): every 5 s the node reads the addresses
 * of its interfaces, without network traffic. A change is a different set of addresses (their
 * order does not count) that is still there at the next read, so a short flap causes nothing;
 * or that all direct connections over the network were lost within 5 s (at least two, without
 * `$goaway`), which counts at once. The node acts at most once per hold-off: 60 s after a
 * change, doubled with each further change up to 30 min; once the hold-off has passed
 * without a change for another 30 min, back to 60 s. What the node does on a change is in `netchange.ts`.
 *
 * Same in Go (`netwatch.go`) and Rust (`netwatch.rs`).
 */
import { createSocket } from "node:dgram";
import { isIPv6 } from "node:net";
import { networkInterfaces } from "node:os";
import { canonicalIp } from "./audit-entry.ts";

/** How often the node reads its interfaces (VM14); a change counts at the second read, so after 5 to 10 s (NW1). */
export const NET_TICK_MS = 5_000;
/** All direct connections lost within this time count as a network change (VM14). */
export const NET_LOST_WINDOW_MS = 5_000;
/** At least this many lost connections for that (one alone says nothing about the own network). */
export const NET_LOST_MIN = 2;
/** Shortest and longest time between two network changes the node acts on; this long quiet resets it. */
export const NET_HOLD_MIN_MS = 60_000;
export const NET_HOLD_MAX_MS = 30 * 60_000;

/**
 * State of the watch: the addresses at the last change acted on (or at the start), a new set
 * read once and waiting for the next read (`seen`), when the node last acted, the current
 * hold-off, whether lost connections are waiting to count, and the times of lost connections
 * within the window.
 */
export type NetWatch = { last: string[]; seen?: string[]; at: number; hold: number; lostPending: boolean; lost: number[] };

/** The addresses of the own interfaces, without loopback, sorted and without duplicates. */
export function interfaceAddrs(): string[] {
	const out: string[] = [];
	for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (!a.internal) out.push(a.address);
	return normAddrs(out);
}

/**
 * Does the machine still have this address? A socket can only be bound to one it has; nothing is
 * sent. True when that cannot be told, as for a link-local one without its zone.
 */
export function ownAddr(address: string): Promise<boolean> {
	const ip = canonicalIp(address) ?? address;
	if (/^(127\.|::1$|::$|0\.0\.0\.0$)/.test(ip) || (/^fe[89ab]/i.test(ip) && !ip.includes("%"))) return Promise.resolve(true);
	return new Promise((resolve) => {
		const s = createSocket(isIPv6(ip) ? "udp6" : "udp4");
		s.once("error", (e: NodeJS.ErrnoException) => {
			s.close();
			resolve(e.code !== "EADDRNOTAVAIL");
		});
		s.bind({ address: ip, port: 0, exclusive: true }, () => {
			s.close();
			resolve(true);
		});
	});
}

/** Sorted and without duplicates: the order of the interfaces does not count. */
export function normAddrs(list: string[]): string[] {
	return [...new Set(list)].sort();
}

/** The same set of addresses? */
export function sameAddrs(a: string[], b: string[]): boolean {
	const x = normAddrs(a);
	const y = normAddrs(b);
	return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** A watch that starts with the given addresses (no change at the start). */
export function createNetWatch(list: string[]): NetWatch {
	return { last: normAddrs(list), at: Number.NEGATIVE_INFINITY, hold: NET_HOLD_MIN_MS, lostPending: false, lost: [] };
}

/**
 * Is this set of addresses, different from the one last acted on, read a second time? Then addresses
 * that are gone are gone, also while the hold-off runs (NW2). Asked before `netCheck`.
 */
export function netSettled(w: NetWatch, list: string[]): boolean {
	return w.seen !== undefined && sameAddrs(list, w.seen);
}

/**
 * After reading the interfaces: true when the node acts on a network change now. A new set
 * counts once it is read a second time; within the hold-off it waits for a later read; if the
 * addresses are back by then, nothing.
 */
export function netCheck(w: NetWatch, list: string[], now: number): boolean {
	const l = normAddrs(list);
	if (!w.lostPending) {
		if (sameAddrs(l, w.last)) {
			delete w.seen;
			return false;
		}
		if (!w.seen || !sameAddrs(l, w.seen)) {
			w.seen = l; // first read of a new set: still there at the next one?
			return false;
		}
	}
	if (now - w.at < w.hold) return false;
	// changes in a row: doubled hold-off; 30 min quiet after it: back to the shortest
	w.hold = now - w.at < w.hold + NET_HOLD_MAX_MS ? Math.min(w.hold * 2, NET_HOLD_MAX_MS) : NET_HOLD_MIN_MS;
	w.at = now;
	w.last = l;
	delete w.seen;
	w.lostPending = false;
	return true;
}

/**
 * A direct connection over the network was lost (no `$goaway`); `open` is the number still
 * open. True when that makes all of them lost within 5 s, at least two: then `netCheck` counts
 * it as a change.
 */
export function netLost(w: NetWatch, now: number, open: number): boolean {
	w.lost = [...w.lost.filter((t) => now - t < NET_LOST_WINDOW_MS), now];
	if (open > 0 || w.lost.length < NET_LOST_MIN) return false;
	w.lost = [];
	w.lostPending = true;
	return true;
}
