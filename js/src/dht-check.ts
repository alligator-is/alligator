/**
 * Which contacts a node with `"verify"` checks next with `node.dht.join` (SPEC 2.3, PLANUNG DH14,
 * DH16), as functions without network, clock and randomness. Whoever names itself in a request
 * could otherwise make the node open any number of TCP connections:
 *
 * - At most `DHT_CHECKS` at once, `DHT_CHECKS_UNASKED` of them for contacts that nobody waits for,
 *   and never two for one source (IPv4 address or IPv6 /64).
 * - First those a search or the start waits for (`urgent`), then those whose source had the fewest
 *   failed checks in the last hour, then in the order they came.
 * - At most `DHT_CHECKS_WAITING` wait. Beyond, the last one of the source with the most goes.
 * - After a failed check a contact waits for 1, 2, 4 … 60 min.
 *
 * A contact is `key` (peer ID and address): nobody can keep another node out with its peer ID.
 *
 * Same in Go (`dht_check.go`) and Rust (`dht_check.rs`), checked with vectors/dht-check.json.
 */

/** Checks at the same time. */
export const DHT_CHECKS = 4;
/** Of these at most so many for contacts that no search waits for. */
export const DHT_CHECKS_UNASKED = 3;
/** Contacts that wait for their check. */
export const DHT_CHECKS_WAITING = 64;
/** Pause of a contact after its first failed check; it doubles with each further one. */
export const DHT_CHECK_PAUSE_MS = 60_000;
/** Longest pause. */
export const DHT_CHECK_PAUSE_MAX_MS = 3_600_000;
/** Failed checks of a source count for this long after the last one. */
export const DHT_CHECK_SOURCE_MS = 3_600_000;
/** Contacts and sources with failed checks that are remembered; beyond, all are forgotten. */
export const DHT_CHECK_MEMORY = 10_000;
/** A contact is checked again in the last hour (or half, if it was verified for less than two). */
export const DHT_RENEW_MS = 3_600_000;
/** At the earliest this long after the last check. */
export const DHT_RENEW_MIN_MS = 60_000;

type Entry = { key: string; source: string; urgent: boolean };

/** The checks of a node: running and waiting ones, and what has failed. */
export type DhtChecks = {
	running: Entry[];
	/** in the order they came */
	waiting: Entry[];
	/** per contact: failed checks in a row, and until when (clock) it pauses */
	failed: Map<string, { times: number; until: number }>;
	/** per source: failed checks, and when the last one was (clock) */
	sources: Map<string, { times: number; at: number }>;
};

export const createDhtChecks = (): DhtChecks => ({ running: [], waiting: [], failed: new Map(), sources: new Map() });

/** Does this contact still pause after a failed check? */
export const dhtCheckPaused = (c: DhtChecks, key: string, clockMs: number): boolean => clockMs < (c.failed.get(key)?.until ?? -Infinity);

/** The entry that goes when too many wait: the last one of the source with the most, urgent ones only if there are no others. */
function surplus(c: DhtChecks): Entry {
	const others = c.waiting.filter((e) => !e.urgent);
	const list = others.length > 0 ? others : c.waiting;
	const count = new Map<string, number>();
	for (const e of list) count.set(e.source, (count.get(e.source) ?? 0) + 1);
	const most = Math.max(...count.values());
	return list.findLast((e) => count.get(e.source) === most)!;
}

/**
 * Someone wants this contact to be checked; `urgent`: a search or the start waits for it. False if
 * it is not: it pauses, or too many wait. `dropped` is another one that has lost its place.
 */
export function dhtCheckWant(c: DhtChecks, key: string, source: string, urgent: boolean, clockMs: number): { wanted: boolean; dropped?: string } {
	const known = [...c.running, ...c.waiting].find((e) => e.key === key);
	if (known) {
		known.urgent ||= urgent;
		return { wanted: true };
	}
	if (dhtCheckPaused(c, key, clockMs)) return { wanted: false };
	c.waiting.push({ key, source, urgent });
	if (c.waiting.length <= DHT_CHECKS_WAITING) return { wanted: true };
	const out = surplus(c);
	c.waiting = c.waiting.filter((e) => e !== out);
	return out.key === key ? { wanted: false } : { wanted: true, dropped: out.key };
}

/** The contacts to check now; they count as running from here on. */
export function dhtCheckNext(c: DhtChecks, clockMs: number): string[] {
	const out: string[] = [];
	const fails = (e: Entry) => {
		const s = c.sources.get(e.source);
		return s && clockMs - s.at < DHT_CHECK_SOURCE_MS ? s.times : 0;
	};
	while (c.running.length < DHT_CHECKS) {
		const room = c.running.filter((e) => !e.urgent).length < DHT_CHECKS_UNASKED;
		let best: Entry | undefined;
		for (const e of c.waiting) {
			if ((!e.urgent && !room) || c.running.some((r) => r.source === e.source)) continue;
			if (!best || Number(best.urgent) - Number(e.urgent) < 0 || (best.urgent === e.urgent && fails(e) < fails(best))) best = e;
		}
		if (!best) break;
		c.waiting = c.waiting.filter((e) => e !== best);
		c.running.push(best);
		out.push(best.key);
	}
	return out;
}

/** Writes into a memory that forgets everything when it is full. */
function remember<T>(m: Map<string, T>, key: string, v: T): void {
	if (!m.has(key) && m.size >= DHT_CHECK_MEMORY) m.clear();
	m.set(key, v);
}

/** A check is over. */
export function dhtCheckDone(c: DhtChecks, key: string, ok: boolean, clockMs: number): void {
	const e = c.running.find((x) => x.key === key);
	if (!e) return;
	c.running = c.running.filter((x) => x !== e);
	const s = c.sources.get(e.source);
	if (ok) {
		c.failed.delete(key);
		c.sources.delete(e.source);
		return;
	}
	const times = (c.failed.get(key)?.times ?? 0) + 1;
	remember(c.failed, key, { times, until: clockMs + Math.min(DHT_CHECK_PAUSE_MS * 2 ** Math.min(times - 1, 30), DHT_CHECK_PAUSE_MAX_MS) });
	remember(c.sources, e.source, { times: (s && clockMs - s.at < DHT_CHECK_SOURCE_MS ? s.times : 0) + 1, at: clockMs });
}

/** The contact is verified without its own check: it waits no longer, and its failed ones are forgotten. */
export function dhtCheckForget(c: DhtChecks, key: string): void {
	c.waiting = c.waiting.filter((e) => e.key !== key);
	c.failed.delete(key);
}

/** Forgets the sources whose failed checks count no more (14.3); nothing else changes by it. */
export function dhtCheckSweep(c: DhtChecks, clockMs: number): void {
	for (const [source, s] of c.sources) if (clockMs - s.at >= DHT_CHECK_SOURCE_MS) c.sources.delete(source);
}

/** Is it time to check a contact again that was verified at `from` and is so up to `until` (ms of one clock)? */
export const dhtRenewDue = (from: number, until: number, now: number): boolean =>
	now - from >= DHT_RENEW_MIN_MS && until - now <= Math.min(DHT_RENEW_MS, Math.floor((until - from) / 2));
