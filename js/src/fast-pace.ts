/**
 * How much of a fast stream may be under way (SPEC 5.7). Each CREDIT of the other side confirms 8 items. From
 * that the sender learns how much the way takes and how long it needs at best, and sends only so much that at
 * most `aheadMs` of it waits on the way. The rest waits here, where the oldest can still go and where the
 * application sees it (`streamLine`). Same behaviour as go/fast_pace.go and rust/src/fast_pace.rs.
 */
import { STREAM_WINDOW } from "./callstate.ts";
import { fastQueue } from "./fast-queue.ts";
import type { CallEntry } from "./rpc-calls.ts";
import type { RpcConn } from "./rpc.ts";
import type { Stream } from "./stream.ts";

/** So many items one CREDIT confirms. */
export const PACE_STEP = 8;
/** So many may always be under way, so that a CREDIT comes back. */
const LEAST = 12;
/** And so many as long as nothing is known about the way. */
const FIRST = 32;
/** The way has become slower than its rate says once a CREDIT is late by so many times `aheadMs`. */
const LATE = 3;
/** `aheadMs` is at least that: the clock and the other side are not more exact. */
const LEAST_AHEAD_MS = 20;
/** How long the quickest trip counts, and the fastest rate. */
const TRIP_COUNTS_MS = 20_000;
const RATE_COUNTS_MS = 500;
/** Over so much time `LineState.rate` goes. */
const RATE_OVER_MS = 300;

/** What a sender knows about the way of a fast stream (`streamLine`). */
export type LineState = {
	/** The way is slower than it can be: something waits on it. A program that can send less does it now, before items are dropped. */
	slow: boolean;
	/** Own items that wait here, their bytes, and for how long the oldest does. */
	waiting: number;
	waitingBytes: number;
	waitsMs: number;
	/** Bytes per second that went through in the last 300 ms. While `slow`, this is what the way takes. */
	rate: number;
	/** Bytes that are under way, without a CREDIT for them yet. */
	underWay: number;
	/** How long the last items took to get there and be confirmed, and the shortest of that lately. */
	tripMs: number;
	quickestMs: number;
	/** Own items of this call that never went out, because newer ones took their place. */
	dropped: number;
};

/** `before`, `beforeAt`: what was confirmed until then, and when the last of it was; `full`: more waited then, so the rate is that of the way and not that of the application. */
type Sent = { at: number; size: number; before: number; beforeAt: number; full: boolean };

/** `older`: items under way that went out before the first one here; none yet: undefined. Times in ms. */
export type Pace = { aheadMs: number; older?: number; sent: Sent[]; bytes: number; confirmed: number; confirmedAt: number; trips: { at: number; took: number }[]; rates: { at: number; rate: number }[]; lastTrip: number; lately: { at: number; bytes: number }[] };

export const newPace = (aheadMs: number): Pace => ({ aheadMs: Math.max(aheadMs, LEAST_AHEAD_MS), sent: [], bytes: 0, confirmed: 0, confirmedAt: 0, trips: [], rates: [], lastTrip: 0, lately: [] });

const quickest = (p: Pace): number | undefined => (p.trips.length === 0 ? undefined : Math.min(...p.trips.map((x) => x.took)));

/** Do the CREDITs take longer than at best? Then something waits on the way. Otherwise it is only the application that sends more than before. */
export function isSlow(p: Pace, now: number): boolean {
	const best = quickest(p);
	if (best === undefined) return false;
	const most = best + p.aheadMs / 2;
	const due = p.sent[PACE_STEP - 1];
	return p.lastTrip > most || (due !== undefined && now - due.at > most);
}

/** May the next item go out? If not, it may with the next CREDIT, never only because time goes by. */
export function mayPace(p: Pace, now: number): boolean {
	if (p.sent.length < LEAST) return true;
	const best = quickest(p);
	if (best === undefined || p.rates.length === 0) return p.sent.length < FIRST;
	if (now - p.sent[PACE_STEP - 1]!.at > best + LATE * p.aheadMs) return false;
	const more = isSlow(p, now) ? 1 : 2; // a free way may take more than it had to until now
	const rate = Math.max(...p.rates.map((x) => x.rate));
	return p.bytes < (more * rate * (best + p.aheadMs)) / 1000 + ((p.bytes / p.sent.length) * PACE_STEP) / 2;
}

/** An item goes out. `underWay`: how many are there without a CREDIT; `full`: more wait. */
export function pacedOut(p: Pace, now: number, size: number, underWay: number, full: boolean): void {
	p.older ??= underWay;
	if (p.sent.length === 0) p.confirmedAt = now;
	p.sent.push({ at: now, size, before: p.confirmed, beforeAt: p.confirmedAt, full });
	p.bytes += size;
}

/** A CREDIT confirms the `n` oldest items. */
export function paceCredit(p: Pace, now: number, n: number): void {
	const older = Math.min(p.older ?? 0, n);
	if (p.older !== undefined) p.older -= older;
	const went = p.sent.splice(0, n - older);
	const last = went.at(-1);
	if (!last) return;
	const bytes = went.reduce((sum, x) => sum + x.size, 0);
	p.bytes -= bytes;
	p.confirmed += bytes;
	p.lately = [...p.lately.filter((x) => now - x.at < RATE_OVER_MS), { at: now, bytes }];
	p.confirmedAt = now;
	p.lastTrip = now - last.at;
	p.trips.push({ at: now, took: p.lastTrip });
	while (now - p.trips[0]!.at >= TRIP_COUNTS_MS) p.trips.shift();
	const rate = ((p.confirmed - last.before) * 1000) / Math.max(now - last.beforeAt, p.lastTrip, 1);
	if (last.full || p.rates.every((x) => rate >= x.rate)) p.rates.push({ at: now, rate });
	while (p.rates.length > 1 && now - p.rates[0]!.at > RATE_COUNTS_MS) p.rates.shift(); // an old one goes only if there is a newer one
}

/** Has the other side let more items come at once than the initial window (`widen`)? */
const peerWidened = (c: RpcConn, e: CallEntry): boolean => !!e.laterWide || (e.firstCredit !== undefined && e.firstCredit.n + STREAM_WINDOW === fastQueue(c, e) && (e.firstCredit.early || e.firstCredit.n !== PACE_STEP));

/** So many items this side has sent without a CREDIT for them yet. */
export const underWay = (c: RpcConn, e: CallEntry): number => Math.max((peerWidened(c, e) ? fastQueue(c, e) : STREAM_WINDOW) - e.st.out, 0);

/** A CREDIT for what this side sends, before the step of the call. */
export function onCredit(c: RpcConn, e: CallEntry, n: number): void {
	const before = peerWidened(c, e);
	e.firstCredit ??= { n, early: STREAM_WINDOW - e.st.out < PACE_STEP }; // before one for 8 items can come
	if (n !== PACE_STEP && n + STREAM_WINDOW === fastQueue(c, e)) e.laterWide = true;
	if (!before && peerWidened(c, e)) return; // it confirms nothing
	if (e.pace) paceCredit(e.pace, performance.now(), n);
}

/**
 * From now on at most so much of what this side sends in this fast stream waits on the way, for example 50 ms.
 * Without it a slow way fills up with items that are old when they arrive. What does not go out waits here, up to
 * `queue` items, and `streamLine` says so. A handler finds its stream in `call.stream`.
 */
export function streamPace(s: Stream, aheadMs: number): void {
	const e = s.entry;
	if (e.pace) e.pace.aheadMs = Math.max(aheadMs, LEAST_AHEAD_MS);
	else e.pace = newPace(aheadMs);
}

/** How the way of a fast stream is right now. All but `waiting…`, `waitsMs` and `dropped` need `streamPace`. */
export function streamLine(s: Stream): LineState {
	const { own = [], pace: p, dropped = 0 } = s.entry;
	const now = performance.now();
	return {
		slow: !!p && isSlow(p, now),
		waiting: own.length,
		waitingBytes: own.reduce((sum, x) => sum + x.frame.length, 0),
		waitsMs: own[0] ? now - own[0].since : 0,
		rate: ((p?.lately ?? []).filter((x) => now - x.at < RATE_OVER_MS).reduce((sum, x) => sum + x.bytes, 0) * 1000) / RATE_OVER_MS,
		underWay: p?.bytes ?? 0,
		tripMs: p?.lastTrip ?? 0,
		quickestMs: (p && quickest(p)) ?? 0,
		dropped,
	};
}
