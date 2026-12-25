/**
 * Which packets have arrived and which are lost (RFC 9002), the round trip, and the samples for
 * the control. One round trip and one timer for the whole connection, so a call that lost its only
 * packet does not have to wait for a first estimate. Times are given by the caller, in ms.
 */
import type { Control, Mark, Path, Start } from "./control.ts";
import type { Ranges } from "./ranges.ts";
import type { Part } from "./streams.ts";

/** When a packet counts as lost, and when something is sent. */
export type Rules = {
	/** So many newer packets have arrived before an older one counts as lost. */
	threshold: number;
	/** Waits longer once a packet that counted as lost has arrived after all. */
	learns: boolean;
	/** Longest time an acknowledgment waits. */
	ackDelay: number;
	/** Every packet has a waiting time of its own, at least so long, and longer each time it is sent again. */
	each?: { least: number; growth: number };
	/** Data is sent only so often, or at any time (0). */
	tick: number;
};
/** The rules of RFC 9002: at the end a question for all packets together, then twice as late. */
export const USUAL: Rules = { threshold: 3, learns: true, ackDelay: 5, tick: 0 };

/** What the timers of the other side add to the delay of an acknowledgment. */
const TIMER_MS = 2;
const MAX_THRESHOLD = 2000;
/** A round trip before anything is known (RFC 9002 6.2.2). */
const FIRST_RTT_MS = 333;

export type Sent = Mark & {
	n: number;
	parts: Part[];
	/** Counts as lost since this recovery, or 0; it stays here for a while, because it may only be late. */
	gone: number;
	/** Tries a larger size: its loss says nothing about the line. */
	probe: boolean;
	/** Newest packet that an acknowledgment in it names, or -1. */
	ackTo: number;
	/** What to send again besides the pieces. */
	again: Array<() => void>;
	/** Its own waiting time, only with `each`. */
	wait: number;
};

export type Recovery = {
	path: Path;
	control: Control;
	rules: Rules;
	/** Packets from number `base` on; undefined: arrived, or asks for no acknowledgment. */
	sent: Array<Sent | undefined>;
	base: number;
	largest: number;
	rttVar: number;
	latest: number;
	lossAt: number;
	lastAt: number;
	timeouts: number;
	/** How many newer packets, or how much longer than a round trip, before one counts as lost. */
	threshold: number;
	factor: number;
	recoveryAt: number;
	/** Packets of this recovery that really seem lost. */
	missing: number;
	/** The window was full before this packet was sent. */
	fullUntil: number;
	counts: { sent: number; lost: number; late: number; timeouts: number };
};

export function createRecovery(mss: number, rtt: number | undefined, start: Start, now: number, rules = USUAL): Recovery {
	const srtt = rtt ?? 0;
	const path: Path = { mss, inFlight: 0, delivered: 0, lost: 0, deliveredAt: now, firstSentAt: now, appLimited: 0, srtt, minRtt: Infinity, windowLimited: false, recovering: false };
	return {
		path, control: start(path, now), rules, sent: [], base: 0, largest: -1, rttVar: (srtt || FIRST_RTT_MS) / 2, latest: srtt || FIRST_RTT_MS, lossAt: 0, lastAt: now, timeouts: 0,
		threshold: rules.threshold, factor: 9 / 8, recoveryAt: -1, missing: 0, fullUntil: 0, counts: { sent: 0, lost: 0, late: 0, timeouts: 0 },
	};
}

/** The first round trip, once it is known: the control begins with it. */
export function knowRtt(r: Recovery, rtt: number, start: Start): void {
	[r.path.srtt, r.latest, r.rttVar] = [rtt, rtt, rtt / 2];
	r.control = start(r.path, performance.now());
}

export const nextNumber = (r: Recovery) => r.base + r.sent.length;

/** A packet that only acknowledges: takes a number, nobody waits for it. */
export const onQuiet = (r: Recovery) => void r.sent.push(undefined);

export function onSent(r: Recovery, size: number, now: number, more: Pick<Sent, "parts" | "probe" | "ackTo" | "again">): void {
	const { path, rules } = r;
	r.control.onSend(now);
	if (path.inFlight === 0) path.firstSentAt = path.deliveredAt = now;
	path.inFlight += size;
	const mark: Mark = { size, sentAt: now, delivered: path.delivered, deliveredAt: path.deliveredAt, firstSentAt: path.firstSentAt, appLimited: path.appLimited > 0, inFlight: path.inFlight, lost: path.lost };
	const tries = Math.max(0, ...more.parts.map((p) => p.tries));
	const wait = rules.each ? Math.max(rules.each.least, (path.srtt || FIRST_RTT_MS) + Math.max(4 * r.rttVar, rules.tick)) * rules.each.growth ** tries : 0;
	r.sent.push({ ...mark, ...more, n: nextNumber(r), gone: 0, wait });
	r.lastAt = now;
	r.counts.sent++;
}

export const hasRoom = (r: Recovery) => r.path.inFlight + r.path.mss <= r.control.window();

/** Called when there is more to send than the window allows. */
export function onFull(r: Recovery): void {
	r.path.windowLimited = true;
	r.fullUntil = nextNumber(r);
}

/** Called when there is nothing to send although the window allows it. */
export function onIdle(r: Recovery): void {
	r.path.appLimited = Math.max(r.path.delivered + r.path.inFlight, 1);
}

/** Gives the packets that have arrived now, and those that count as lost now. */
export function onAck(r: Recovery, ranges: Ranges, now: number): { arrived: Sent[]; lost: Sent[] } {
	const { path, base } = r;
	const largest = ranges[ranges.length - 1][1] - 1;
	if (largest >= nextNumber(r)) throw new RangeError("acknowledges a packet that was never sent");
	const arrived: Sent[] = [];
	for (let i = ranges.length - 1; i >= 0 && ranges[i][1] > base; i--)
		for (let n = ranges[i][1] - 1; n >= Math.max(ranges[i][0], base); n--) {
			const p = r.sent[n - base];
			if (!p) continue;
			arrived.push(p);
			r.sent[n - base] = undefined;
		}
	if (!arrived.length) return { arrived, lost: [] };

	const newest = arrived[0];
	let acked = 0;
	let late = false;
	for (const p of arrived) {
		if (p.gone) {
			onLate(r, p, now);
			late = true;
		} else path.inFlight -= p.size;
		acked += p.size;
	}
	path.delivered += acked;
	path.deliveredAt = now;
	path.firstSentAt = newest.sentAt;
	r.largest = Math.max(r.largest, largest);
	if (path.appLimited && path.delivered > path.appLimited) path.appLimited = 0;
	const rtt = newest.n === largest ? now - newest.sentAt : -1;
	if (rtt >= 0) onRtt(r, rtt);
	if (path.recovering && newest.sentAt > r.recoveryAt) {
		path.recovering = false;
		r.control.onRecovery(false, now);
	}
	// everything that was missing has arrived after all
	if (late && r.missing === 0) r.control.onSpurious(now);
	const lost = findLost(r, now);
	// the rate: what arrived between two moments, over the longer of the times to send and to arrive
	const interval = Math.max(newest.sentAt - newest.firstSentAt, now - newest.deliveredAt);
	const delivered = path.delivered - newest.delivered;
	const rate = interval > 0 && interval >= path.minRtt ? delivered / interval : 0;
	r.control.onAck({ rate, appLimited: newest.appLimited, delivered, priorDelivered: newest.delivered, inFlight: newest.inFlight, lost: Math.max(0, path.lost - newest.lost), acked, rtt }, now);
	if (newest.n >= r.fullUntil) path.windowLimited = false;
	r.timeouts = 0;
	forget(r, now);
	return { arrived, lost };
}

function onRtt(r: Recovery, rtt: number): void {
	const { path } = r;
	const first = path.minRtt === Infinity;
	path.minRtt = Math.min(path.minRtt, rtt);
	r.latest = rtt;
	r.rttVar = first ? rtt / 2 : 0.75 * r.rttVar + 0.25 * Math.abs(path.srtt - rtt);
	path.srtt = first ? rtt : 0.875 * path.srtt + 0.125 * rtt;
}

/** A packet that counted as lost was only late: wait longer from now on. */
function onLate(r: Recovery, p: Sent, now: number): void {
	r.path.lost -= p.size;
	r.counts.late++;
	if (p.gone === r.recoveryAt) r.missing--;
	if (!r.rules.learns) return;
	r.threshold = Math.min(MAX_THRESHOLD, Math.max(r.threshold, r.largest - p.n + 1));
	r.factor = Math.min(2, Math.max(r.factor, (1.05 * (now - p.sentAt)) / Math.max(r.path.srtt, r.latest)));
}

/** Older than `threshold` newer ones that have arrived, or than 9/8 of a round trip. */
function findLost(r: Recovery, now: number): Sent[] {
	if (r.rules.each) return findEachLost(r, now);
	const lost: Sent[] = [];
	const wait = Math.max(r.factor * Math.max(r.path.srtt, r.latest), 1);
	r.lossAt = 0;
	for (let n = r.base; n < r.largest; n++) {
		const p = r.sent[n - r.base];
		if (!p || p.gone) continue;
		if (r.largest - n < r.threshold && p.sentAt + wait > now) {
			r.lossAt = p.sentAt + wait;
			break;
		}
		lost.push(p);
	}
	for (const p of lost) onLost(r, p, now);
	return lost;
}

/** The same when every packet has its own waiting time: also the newest ones may be lost. */
function findEachLost(r: Recovery, now: number): Sent[] {
	const lost: Sent[] = [];
	let [next, late] = [Infinity, false];
	for (const p of r.sent) {
		if (!p || p.gone) continue;
		const over = p.sentAt + p.wait <= now;
		if (over || r.largest - p.n >= r.threshold) lost.push(p);
		else next = Math.min(next, p.sentAt + p.wait);
		if (!over) continue;
		late = true;
		for (const x of p.parts) x.tries++;
	}
	r.lossAt = next === Infinity ? 0 : next;
	for (const p of lost) onLost(r, p, now);
	if (late) {
		r.counts.timeouts++;
		r.control.onTimeout?.();
	}
	return lost;
}

function onLost(r: Recovery, p: Sent, now: number): void {
	const { path } = r;
	path.inFlight -= p.size;
	p.gone = Math.max(r.recoveryAt, 1);
	if (p.probe) return;
	r.counts.lost++;
	path.lost += p.size;
	if (p.sentAt > r.recoveryAt) {
		r.control.onRecovery(true, now);
		path.recovering = true;
		r.recoveryAt = now;
		r.missing = 0;
	}
	p.gone = r.recoveryAt;
	r.missing++;
	r.control.onLost(p, now);
}

/** Lost packets are kept for some round trips, to notice when they were only late. */
function forget(r: Recovery, now: number): void {
	const old = now - 3 * timeout(r);
	let n = 0;
	while (n < r.sent.length) {
		const p = r.sent[n];
		if (p && !(p.gone && p.sentAt < old)) break;
		n++;
	}
	if (!n) return;
	r.sent.splice(0, n);
	r.base += n;
}

export const timeout = (r: Recovery) => (r.path.srtt || FIRST_RTT_MS) + Math.max(4 * r.rttVar, 1) + r.rules.ackDelay + TIMER_MS;

/** When something has to happen although nothing arrives. */
export function deadline(r: Recovery): number {
	if (r.lossAt) return r.lossAt;
	if (r.rules.each) return r.path.inFlight > 0 ? r.lastAt + (r.sent.at(-1)?.wait ?? 0) : Infinity;
	return r.path.inFlight > 0 ? r.lastAt + timeout(r) * 2 ** Math.min(r.timeouts, 6) : Infinity;
}

/** Gives the packets that count as lost now, or the oldest one, to be sent again without waiting. */
export function onDeadline(r: Recovery, now: number): { lost: Sent[]; oldest?: Sent } {
	if (r.lossAt || r.rules.each) return { lost: findLost(r, now) };
	r.timeouts++;
	r.counts.timeouts++;
	if (r.timeouts === 3) r.control.onCollapse();
	return { lost: [], oldest: r.sent.find((p) => p && !p.gone && p.parts.some((x) => !x.done)) };
}
