/**
 * How much of a fast stream may be under way (SPEC 5.7). A CREDIT of the other side confirms 8 items. From that
 * the sender learns how much the way takes and how long it needs at best, and sends only so much that at most
 * `aheadMs` of it waits on the way. The rest waits here, where the oldest can still go and where the application
 * sees it (`streamLine`). Same behaviour as go/fast_pace.go and rust/src/fast_pace.rs.
 */
import { STREAM_WINDOW } from "./callstate.ts";
import { fastQueue } from "./fast-queue.ts";
import type { CallEntry } from "./rpc-calls.ts";
import type { RpcConn } from "./rpc.ts";
import { MAX_FAST_QUEUE } from "./schema.ts";
import type { Stream } from "./stream.ts";

/** So many items one CREDIT confirms. */
export const PACE_STEP = 8;
/** So many may always be under way, so that a CREDIT comes back. */
const LEAST = 12;
/** And so many as long as nothing is known about the way. */
const FIRST = 32;
/** The way has become slower than its rate says once a CREDIT is late by so many times `aheadMs`, or a quarter of the trip if that is more. */
const LATE = 3;
/** `aheadMs` is at least that: the clock and the other side are not more exact. */
const LEAST_AHEAD_MS = 20;
/** And at most that: what is older is not fast data any more. */
const MOST_AHEAD_MS = 60_000;
/** How long the quickest trip counts, the fastest rate, and the last trip for `slow`. */
const TRIP_COUNTS_MS = 20_000;
const RATE_COUNTS_MS = 500;
const SLOW_COUNTS_MS = 500;
/** Over so much time `LineState.rate` goes. */
const RATE_OVER_MS = 300;
/** After so much time in which the way was always slow it is clear that it is full, and the sender looks whether it has become longer. */
const LOOK_AFTER_MS = 500;
/** The next time it looks only after so much time: before the quickest trip counts no more. */
const LOOK_EVERY_MS = 15_000;
/** But so soon if much less goes through than the last time, or if two looks did not agree. */
const LOOK_SOON_MS = 3000;
/** On a slow way it waits so long for a moment in which hardly anything is under way anyway: holding back would cost a pause. */
const LOOK_WAITS_MS = 4000;
/** A rate that has not grown for so long is that of the way. */
const RATE_SETTLED_MS = 4000;

/** What a sender knows about the way of a fast stream (`streamLine`). */
export type LineState = {
	/**
	 * The way takes less than is sent: items take longer than at best, and here one has waited for half of `aheadMs`, too, or
	 * one was dropped in the last 300 ms. A program that can send less does it now.
	 */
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

/**
 * A look at 8 items before which hardly anything waited on the way. `asked`: the sender wanted it (`holds`, `wants`),
 * `forced`: and held items back for it.
 * `start`: when they went out; `last`: when the last CREDIT before that came; `ahead`: what was under way then, of
 * which `before` items still are, and `goneAt`, when the CREDIT for the last of it came. Of the 8, once they have come:
 * their `trip`, their `bytes`, when their CREDIT came (`at`), and how long after `goneAt` (`gap`).
 */
type Look = { asked: boolean; forced: boolean; start: number; last: number; ahead: Sent[]; before: number; goneAt?: number; trip?: number; bytes: number; at: number; gap?: number };

/** What a sender knows. Times in ms. */
export type Pace = {
	aheadMs: number;
	/** items under way that went out before the first one here; none yet: undefined */
	older?: number;
	sent: Sent[];
	bytes: number;
	confirmed: number;
	confirmedAt: number;
	/** The first is the best that still counts; behind it only what may be the best later. */
	trips: { at: number; took: number }[];
	rates: { at: number; rate: number }[];
	lastTrip: number;
	lastTripAt: number;
	lately: { at: number; bytes: number }[];
	/** when an item was last dropped here, because more than `queue` waited */
	droppedAt: number;
	/** since when each CREDIT was late, and when the last one came late on a way that is full */
	slowSince?: number;
	fullAt: number;
	/** when the rate last grew, and the highest since the way is slow */
	grewAt: number;
	peak?: number;
	/** more went through while the sender looked: otherwise the way runs dry before the next CREDIT comes */
	dry: boolean;
	/** nothing more goes out until hardly anything waits on the way; then the sender looks how long it is */
	holds: boolean;
	/** it looks as soon as hardly anything waits there by itself, and holds nothing back */
	wants: boolean;
	/** a look, at the first items after that */
	look?: Look;
	/** when the last `asked` look ended, and the rate then */
	askedAt: number;
	askedRate: number;
	/** what the last look saw, if that was a longer way; it counts once a second one sees it, too */
	longer?: number;
	/** the second one did not */
	doubt: boolean;
};

const aheadWithin = (aheadMs: number): number => Math.min(Math.max(aheadMs, LEAST_AHEAD_MS), MOST_AHEAD_MS);

export const newPace = (aheadMs: number): Pace => ({ aheadMs: aheadWithin(aheadMs), sent: [], bytes: 0, confirmed: 0, confirmedAt: 0, trips: [], rates: [], lastTrip: 0, lastTripAt: 0, lately: [], droppedAt: -Infinity, fullAt: -Infinity, grewAt: -Infinity, dry: false, holds: false, wants: false, askedAt: -Infinity, askedRate: 0, doubt: false });

/** So many ms the way needs for these bytes at the rate that is known. */
const needs = (p: Pace, bytes: number): number => (p.rates[0] ? (bytes * 1000) / p.rates[0].rate : 0);

/** So many bytes 8 items have. */
const stepBytes = (p: Pace): number => (p.sent.length === 0 ? 0 : (p.bytes / p.sent.length) * PACE_STEP);

/** A trip that takes longer than this waited on the way. Without one that is known: undefined. */
const mostTrip = (p: Pace): number | undefined => (p.trips[0] ? p.trips[0].took + p.aheadMs / 2 : undefined);

/** Do the CREDITs take longer than at best? Then something waits on the way. Otherwise it is only the application that sends more than before. */
export function isSlow(p: Pace, now: number): boolean {
	const most = mostTrip(p);
	if (most === undefined) return false;
	const due = p.sent[PACE_STEP - 1];
	return (p.lastTrip > most && now - p.lastTripAt < SLOW_COUNTS_MS) || (due !== undefined && now - due.at > most);
}

/** Does the sender hold items back to look? Then less is under way than there may be, and what waits here says nothing about the way. */
const looks = (p: Pace): boolean => p.holds || !!p.look?.forced;

/**
 * What `streamLine` says of it, if the oldest item here has waited for `waitsMs`. Nothing during such a look, and nothing as long
 * as all goes out at once: where the trip varies, most take longer than the quickest, and the way is free. An application that
 * then sent less would do so for no reason. With a short `queue` none gets old here, they are dropped before.
 */
export const tellsSlow = (p: Pace, now: number, waitsMs: number): boolean => (waitsMs >= p.aheadMs / 2 || now - p.droppedAt < RATE_OVER_MS) && !looks(p) && isSlow(p, now);

/** A CREDIT that takes even longer: so much waits on the way that nothing more goes out. */
const latest = (p: Pace, best: number): number => best + LATE * Math.max(p.aheadMs, best / 4);

/**
 * Does hardly anything wait on the way? With so much under way it never runs dry. But where 8 items take longer than the
 * quickest trip, two looks may never agree that way: once they did not, the second one waits until nothing at all is there.
 */
function drained(p: Pace): boolean {
	const best = p.trips[0]?.took ?? 0, step = stepBytes(p);
	if (p.sent.length === 0) return true;
	return !(p.doubt && p.longer !== undefined && needs(p, step) > best) && needs(p, p.bytes - step) <= best;
}

/** May the next item go out? If not, it may with the next CREDIT, never only because time goes by. */
export function mayPace(p: Pace, now: number): boolean {
	if (p.sent.length >= MAX_FAST_QUEUE) return false; // no `queue` allows more, whatever credits the other side gives
	if (p.holds) return p.sent.length % PACE_STEP !== 0 || drained(p); // a CREDIT comes only for 8
	if (p.sent.length < (p.look?.forced ? p.look.before + 2 * PACE_STEP : LEAST)) return true;
	const best = p.trips[0]?.took;
	if (best === undefined || !p.rates[0]) return p.sent.length < FIRST;
	if (now - p.sent[PACE_STEP - 1]!.at > latest(p, best)) return false;
	const calm = (now - p.grewAt > RATE_SETTLED_MS ? 2 : 1) * (best + p.aheadMs); // so long after a late CREDIT
	const more = isSlow(p, now) || now - p.fullAt < calm ? 1 : 2; // a free way may take more than it had to until now
	const half = needs(p, stepBytes(p)) / 2;
	return needs(p, p.bytes) < more * (best + (p.dry ? Math.max(p.aheadMs, half) : p.aheadMs)) + half;
}

/** An item goes out. `underWay`: how many are there without a CREDIT; `full`: more wait. */
export function pacedOut(p: Pace, now: number, size: number, underWay: number, full: boolean): void {
	p.older ??= underWay;
	if (p.sent.length === 0) p.confirmedAt = now;
	// Without holding back: where nothing waits here, or where the way is so long that a few items more do not count.
	const may = p.holds || (p.wants && !p.look && (!full || p.trips[0]!.took > p.aheadMs));
	if ((p.sent.length === 0 && p.older === 0) || (may && p.sent.length % PACE_STEP === 0 && drained(p))) {
		p.look = { asked: p.holds || p.wants, forced: p.holds, start: now, last: p.lastTripAt, ahead: p.sent.slice(), before: p.sent.length, bytes: 0, at: now };
		p.holds = p.wants = false;
	}
	p.sent.push({ at: now, size, before: p.confirmed, beforeAt: p.confirmedAt, full });
	p.bytes += size;
}

/** A CREDIT confirms the `n` oldest items. */
export function paceCredit(p: Pace, now: number, n: number): void {
	const older = Math.min(p.older ?? 0, n);
	if (p.older !== undefined) p.older -= older;
	const many = p.sent.length >= (p.sent.at(-1)?.full ? LEAST : 2 * LEAST);
	const held = many && p.sent.at(-1)!.full; // items waited here because of the pace
	const looked = p.holds || !!p.look?.asked;
	const went = p.sent.splice(0, n - older);
	const last = went.at(-1);
	if (!last) return;
	const bytes = went.reduce((sum, x) => sum + x.size, 0);
	p.bytes -= bytes;
	p.confirmed += bytes;
	while (p.lately[0] && now - p.lately[0].at >= RATE_OVER_MS) p.lately.shift();
	p.lately.push({ at: now, bytes });
	p.confirmedAt = p.lastTripAt = now;
	const took = (p.lastTrip = now - last.at);
	while (p.trips.length > 0 && p.trips.at(-1)!.took >= took) p.trips.pop();
	p.trips.push({ at: now, took });
	while (now - p.trips[0]!.at >= TRIP_COUNTS_MS) p.trips.shift();
	const rate = ((p.confirmed - last.before) * 1000) / Math.max(now - last.beforeAt, took, 1);
	const known = p.rates[0]?.rate ?? 0;
	if (rate > 1.1 * known) [p.grewAt, p.fullAt] = [now, -Infinity];
	if (looked && p.rates[0] && rate > 1.05 * p.rates.at(-1)!.rate) p.dry = true;
	if ((last.full && !looked) || !p.rates[0] || rate >= p.rates[0].rate) {
		while (p.rates.length > 0 && p.rates.at(-1)!.rate <= rate) p.rates.pop();
		p.rates.push({ at: now, rate });
	}
	if (looked) p.rates[0]!.at = now;
	// An old one goes only if there is a newer one, and not while less goes through only because the pace lets less out.
	while (p.rates.length > 1 && now - p.rates[0]!.at > RATE_COUNTS_MS && (!held || took > p.trips[0]!.took + needs(p, bytes))) p.rates.shift();
	if (p.slowSince === undefined) p.peak = undefined;
	else if (now - p.slowSince >= LOOK_AFTER_MS) p.peak = Math.max(p.peak ?? 0, rate);
	look(p, now, went.length, bytes, many);
}

/**
 * Has the way become longer, or does something wait on it? In both cases the CREDITs are late, and less under way
 * helps only against the second. The first items after hardly anything waited there tell: from the time between their
 * CREDIT and that for the next 8 follows how long 8 items take one after the other, and so how long these waited for
 * one another and for what was there before. If the rest is still clearly longer than the quickest trip, twice in a
 * row, then the way is, and what was known about it counts no more. Otherwise that is confirmed. `many`: so much is
 * under way that this never comes by itself, and while the way is slow the sender has to hold items back for it now
 * and then. Where 8 items take long that costs a pause. There it first waits for a moment that comes by itself.
 */
function look(p: Pace, now: number, n: number, bytes: number, many: boolean): void {
	if (p.lastTrip <= mostTrip(p)!) p.slowSince = undefined;
	else {
		p.slowSince ??= now;
		if (now - p.slowSince >= LOOK_AFTER_MS || now - p.grewAt > LOOK_AFTER_MS) p.fullAt = now;
	}
	const l = p.look;
	if (l && l.before > 0) {
		l.before = Math.max(l.before - n, 0); // one CREDIT may confirm more than that
		if (l.before === 0) l.goneAt = now;
		return;
	}
	const first = l?.trip === undefined;
	if (l && first) {
		[l.trip, l.bytes, l.at, l.gap] = [p.lastTrip, bytes, now, l.goneAt === undefined ? undefined : now - l.goneAt];
		if (p.sent.length >= PACE_STEP) return;
	}
	if (l) {
		const best = p.trips[0]!;
		// For each byte: as long as between two CREDITs, but no longer than at the rate that is known. Without holding back
		// it is not certain that the 8 followed one another; then also no longer than at the highest rate since then.
		const own = l.forced || !p.peak ? needs(p, 1) : 1000 / p.peak;
		const gap = l.gap === undefined ? own : l.forced ? l.gap / l.bytes : Math.min(l.gap / l.bytes, own);
		const each = Math.max((p.lastTrip - l.trip!) / bytes, first && l.asked ? gap : Math.min((now - l.at) / bytes, gap)); // `first`: no 8 came after them
		let wait = l.last - l.start - best.took; // for what was ahead: until it was through, from when these could be
		for (const x of l.ahead) wait = Math.max(wait, x.at - l.start) + each * x.size;
		const alone = l.trip! - each * l.bytes - Math.max(wait, 0);
		p.look = undefined;
		if (l.asked) [p.askedAt, p.askedRate] = [now, p.rates[0]!.rate];
		if (alone <= (best.took * 9) / 8 + p.aheadMs / 2) {
			p.doubt = p.longer !== undefined;
			if (p.doubt) p.askedAt = now - LOOK_EVERY_MS + LOOK_SOON_MS;
			p.longer = undefined;
			if (alone > best.took) p.trips = [{ at: now, took: alone }];
			else best.at = now;
		} else if (p.longer === undefined) p.longer = l.trip;
		else {
			p.trips = [{ at: now, took: Math.min(l.trip!, p.longer) }];
			p.slowSince = p.longer = undefined;
			p.askedAt = -Infinity;
			p.dry = p.doubt = false;
		}
	}
	p.wants = false;
	const best = p.trips[0]!.took, step = needs(p, stepBytes(p));
	if (p.slowSince === undefined || now - p.slowSince < LOOK_AFTER_MS + 2 * best) return; // the pace gets that long to let less out
	if (p.rates.at(-1)!.at < p.slowSince) return; // the rate is still that of before
	if (p.longer === undefined && now - p.askedAt < (p.rates[0]!.rate < 0.8 * p.askedRate ? LOOK_SOON_MS : LOOK_EVERY_MS)) return;
	if (many && (step <= best / 2 || now - p.slowSince > LOOK_WAITS_MS)) p.holds = true; // until the look begins, also if fewer are under way until then
	else p.wants = true;
}

/** So many items this side has sent without a CREDIT for them yet: of the initial window and of what came to it (`widen`). */
export const underWay = (e: CallEntry): number => Math.max(STREAM_WINDOW + (e.wider ?? 0) - e.st.out, 0);

/**
 * Does a CREDIT come from `widen`, so that it confirms nothing? That is one for other than 8 items, or for more than
 * are under way, as long as the window is no larger than `queue` with it. `queue` undefined: not known yet.
 */
export const widens = (n: number, underWay: number, window: number, queue: number | undefined): boolean => (n !== PACE_STEP || underWay < n) && (queue === undefined || window + n <= queue);

/** A CREDIT for what this side sends, before the step of the call. */
export function onCredit(c: RpcConn, e: CallEntry, n: number): void {
	const queue = e.callee || c.peerFast ? fastQueue(c, e) : undefined;
	const wider = e.wider ?? 0;
	if (widens(n, underWay(e), STREAM_WINDOW + wider, queue)) e.wider = Math.min(wider + n, MAX_FAST_QUEUE);
	else if (e.pace) paceCredit(e.pace, performance.now(), n);
}

/**
 * From now on at most so much of what this side sends in this fast stream waits on the way, for example 50 ms.
 * Without it a slow way fills up with items that are old when they arrive. What does not go out waits here, up to
 * `queue` items, and `streamLine` says so. A handler finds its stream in `call.stream`. Less than 20 ms counts as
 * 20 ms, more than a minute as a minute.
 */
export function streamPace(s: Stream, aheadMs: number): void {
	const e = s.entry;
	if (e.pace) e.pace.aheadMs = aheadWithin(aheadMs);
	else e.pace = newPace(aheadMs);
}

/** How the way of a fast stream is right now. All but `waiting…`, `waitsMs` and `dropped` need `streamPace`. */
export function streamLine(s: Stream): LineState {
	const { own = [], pace: p, dropped = 0 } = s.entry;
	const now = performance.now(), waitsMs = own[0] ? now - own[0].since : 0;
	return {
		slow: !!p && tellsSlow(p, now, waitsMs),
		waiting: own.length,
		waitingBytes: own.reduce((sum, x) => sum + x.frame.length, 0),
		waitsMs,
		rate: ((p?.lately ?? []).filter((x) => now - x.at < RATE_OVER_MS).reduce((sum, x) => sum + x.bytes, 0) * 1000) / RATE_OVER_MS,
		underWay: p?.bytes ?? 0,
		tripMs: p?.lastTrip ?? 0,
		quickestMs: p?.trips[0]?.took ?? 0,
		dropped,
	};
}
