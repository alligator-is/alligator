/**
 * BBR version 3 after draft-ietf-ccwg-bbr-07 (2026-11-02); the numbers in brackets are its
 * sections. It estimates bandwidth and shortest round trip and sends at that rate, instead of
 * taking every loss as a sign of a full line.
 */
import { firstWindow, peak, type Control, type Mark, type Path, type Peaks, type Sample } from "./control.ts";

type State = "startup" | "drain" | "down" | "cruise" | "refill" | "up" | "rtt";
/** Gains for the rate and for the window [5.6.1]. */
const GAINS: Record<State, [rate: number, window: number]> = { startup: [2.77, 2], drain: [0.5, 2], down: [0.9, 2], cruise: [1, 2], refill: [1, 2], up: [1.25, 2.25], rtt: [1, 0.5] };
const LOSS_LIMIT = 0.02;
const BETA = 0.7;
const HEADROOM = 0.15;
const RTT_VALID_MS = 10_000;
const RTT_PROBE_MS = 200;

type Bbr = {
	c: Path;
	window: number;
	rate: number;
	state: State;
	// round trips, counted by packets [5.5.1]
	round: number;
	roundStart: boolean;
	nextRound: number;
	drainRound: number;
	// the model: bandwidth, round trip, what fits into the path [2.9]
	cycle: number;
	bwPeaks: Peaks;
	maxBw: number;
	bw: number;
	bdp: number;
	minRtt: number;
	minRttAt: number;
	rttExpired: boolean;
	extraPeaks: Peaks;
	extra: number;
	extraSince: number;
	extraDelivered: number;
	/** Upper bounds after losses: until the next probe, and for longer. */
	shortBw: number;
	shortInFlight: number;
	longInFlight: number;
	// is the pipe full? [5.3.1.2]
	filled: boolean;
	full: boolean;
	fullBw: number;
	fullCount: number;
	// losses of this round [5.5.10]
	lossRoundEnd: number;
	lossRoundStart: boolean;
	lossInRound: boolean;
	lossEvents: number;
	latestBw: number;
	latestInFlight: number;
	// probing for more [5.3.3]
	cycleAt: number;
	wait: number;
	roundsSinceUp: number;
	stopping: boolean;
	checkLoss: boolean;
	tooHigh: boolean;
	careful: boolean;
	upRounds: number;
	upAcked: number;
	upStep: number;
	// probing for the round trip [5.3.4]
	rttDoneAt: number;
	rttRoundDone: boolean;
	rttWindow: number;
	priorWindow: number;
	idleRestart: boolean;
	undo: { state?: State; shortBw: number; shortInFlight: number; longInFlight: number };
};

export function startBbr(c: Path, now: number): Control {
	const b: Bbr = {
		c, window: firstWindow(c.mss), rate: 0, state: "startup",
		round: 0, roundStart: false, nextRound: 0, drainRound: 0,
		cycle: 0, bwPeaks: [], maxBw: 0, bw: 0, bdp: 0, minRtt: c.srtt || Infinity, minRttAt: now, rttExpired: false,
		extraPeaks: [], extra: 0, extraSince: now, extraDelivered: 0, shortBw: Infinity, shortInFlight: Infinity, longInFlight: Infinity,
		filled: false, full: false, fullBw: 0, fullCount: 0,
		lossRoundEnd: 0, lossRoundStart: false, lossInRound: false, lossEvents: 0, latestBw: 0, latestInFlight: 0,
		cycleAt: 0, wait: 0, roundsSinceUp: 0, stopping: false, checkLoss: false, tooHigh: false, careful: false, upRounds: 0, upAcked: 0, upStep: Infinity,
		rttDoneAt: 0, rttRoundDone: false, rttWindow: Infinity, priorWindow: 0, idleRestart: false,
		undo: { shortBw: Infinity, shortInFlight: Infinity, longInFlight: Infinity },
	};
	firstRate(b, c.srtt);
	return {
		window: () => b.window,
		rate: () => b.rate,
		onSend: (t) => afterIdle(b, t),
		onAck: (s, t) => onAck(b, s, t),
		onLost: (m, t) => onLost(b, m, t),
		onRecovery: (begins) => (begins ? saveState(b) : restoreWindow(b)),
		onCollapse: () => {
			saveState(b);
			b.window = c.inFlight + c.mss;
		},
		onSpurious: (t) => onSpurious(b, t),
		state: () => b.state,
	};
}

function enter(b: Bbr, state: State): void {
	b.state = state;
}

/** Before there is an estimate: the first window in one round trip [5.6.2]. */
const firstRate = (b: Bbr, srtt: number) => (b.rate = (GAINS.startup[0] * firstWindow(b.c.mss)) / (srtt || 1));

function onAck(b: Bbr, s: Sample, now: number): void {
	// the first round trip that is known replaces the guess of 1 ms
	if (b.minRtt === Infinity && s.rtt >= 0) firstRate(b, s.rtt);
	latestSignals(b, s);
	congestionSignals(b, s);
	ackAggregation(b, s, now);
	checkFull(b, s);
	if (b.state === "startup") checkStartup(b, s);
	if (b.state === "drain" && (b.c.inFlight <= inFlightFor(b, 1) || b.round > b.drainRound + 3)) startDown(b, now);
	probeCycle(b, s, now);
	updateMinRtt(b, s, now);
	checkProbeRtt(b, s, now);
	if (b.lossRoundStart) {
		b.latestBw = s.rate;
		b.latestInFlight = s.delivered;
		b.lossEvents = 0;
	}
	b.bw = Math.min(b.maxBw, b.shortBw);
	setRate(b, GAINS[b.state][0]);
	setWindow(b, s);
}

// ---- the model

function startRound(b: Bbr): void {
	b.nextRound = b.c.delivered;
}

/** Bandwidth and data delivered in the last round trip [5.5.10.3]. */
function latestSignals(b: Bbr, s: Sample): void {
	b.latestBw = Math.max(b.latestBw, s.rate);
	b.latestInFlight = Math.max(b.latestInFlight, s.delivered);
	b.lossRoundStart = s.priorDelivered >= b.lossRoundEnd;
	if (b.lossRoundStart) b.lossRoundEnd = b.c.delivered;
}

function congestionSignals(b: Bbr, s: Sample): void {
	b.roundStart = s.priorDelivered >= b.nextRound;
	if (b.roundStart) {
		startRound(b);
		b.round++;
		b.roundsSinceUp++;
	}
	// a sample without enough data only says that there is at least this much [5.5.5]
	if (s.rate > 0 && (s.rate >= b.maxBw || !s.appLimited)) b.maxBw = peak(b.bwPeaks, b.cycle, s.rate, b.cycle - 1);
	if (!b.lossRoundStart) return;
	const probing = b.state === "startup" || b.state === "refill" || b.state === "up";
	if (b.lossInRound && !probing) {
		if (b.shortBw === Infinity) b.shortBw = b.maxBw;
		if (b.shortInFlight === Infinity) b.shortInFlight = b.window;
		b.shortBw = Math.max(b.latestBw, BETA * b.shortBw);
		b.shortInFlight = Math.max(b.latestInFlight, BETA * b.shortInFlight);
	}
	b.lossInRound = false;
}

function resetSignals(b: Bbr): void {
	b.lossInRound = false;
	b.lossEvents = 0;
	b.latestBw = 0;
	b.latestInFlight = 0;
}

function resetShortTerm(b: Bbr): void {
	b.shortBw = Infinity;
	b.shortInFlight = Infinity;
}

/** How much more arrives at once than the bandwidth says: acknowledgments come in bunches [5.5.9]. */
function ackAggregation(b: Bbr, s: Sample, now: number): void {
	let expected = b.bw * (now - b.extraSince);
	if (b.extraDelivered <= expected) {
		b.extraDelivered = 0;
		b.extraSince = now;
		expected = 0;
	}
	b.extraDelivered += s.acked;
	const extra = Math.min(b.extraDelivered - expected, b.window);
	b.extra = peak(b.extraPeaks, b.round, extra, b.round - (b.filled ? 10 : 1) + 1);
}

function resetFull(b: Bbr, bw = 0): void {
	b.fullBw = bw;
	b.fullCount = 0;
	b.full = false;
}

/** Three rounds in which the bandwidth no longer grows by a quarter [5.3.1.2]. */
function checkFull(b: Bbr, s: Sample): void {
	if (b.full || !b.roundStart || s.appLimited) return;
	if (s.rate >= b.fullBw * 1.25) return resetFull(b, s.rate);
	b.full = ++b.fullCount >= 3;
	if (b.full) b.filled = true;
}

const lossTooHigh = (inFlight: number, lost: number) => lost > inFlight * LOSS_LIMIT;

/** More than 2 % lost in a round trip, in at least 6 places, ends the startup too [5.3.1.3]. */
function checkStartup(b: Bbr, s: Sample): void {
	if (!b.filled && b.lossRoundStart && b.c.recovering && b.lossEvents >= 6 && lossTooHigh(s.inFlight, s.lost)) {
		b.undo.state = "startup";
		b.filled = true;
		b.longInFlight = Math.max(b.bdp, b.latestInFlight);
	}
	if (!b.filled) return;
	enter(b, "drain");
	b.drainRound = b.round;
}

function updateMinRtt(b: Bbr, s: Sample, now: number): void {
	b.rttExpired = now > b.minRttAt + RTT_VALID_MS;
	if (b.rttExpired) b.rttWindow = bdpTimes(b, GAINS.rtt[1]);
	if (s.rtt >= 0 && (s.rtt < b.minRtt || b.rttExpired)) {
		b.minRtt = s.rtt;
		b.minRttAt = now;
	}
}

// ---- probing for bandwidth [5.3.3]: slower, steady, fill the pipe, faster

const inCycle = (b: Bbr) => b.state === "down" || b.state === "cruise" || b.state === "refill" || b.state === "up";

function startDown(b: Bbr, now: number): void {
	resetSignals(b);
	b.upStep = Infinity;
	b.roundsSinceUp = Math.random() < 0.5 ? 0 : 1;
	b.wait = 2000 + Math.random() * 1000;
	b.cycleAt = now;
	b.stopping = true;
	startRound(b);
	enter(b, "down");
}

function startRefill(b: Bbr): void {
	resetShortTerm(b);
	b.upRounds = 0;
	b.upAcked = 0;
	b.careful = false;
	b.stopping = false;
	startRound(b);
	enter(b, "refill");
}

function startUp(b: Bbr, s: Sample): void {
	startRound(b);
	resetFull(b, s.rate);
	enter(b, "up");
	raiseStep(b);
}

function raiseStep(b: Bbr): void {
	const growth = 2 ** b.upRounds;
	b.upRounds = Math.min(b.upRounds + 1, 30);
	b.upStep = Math.max(b.window / growth, b.c.mss);
}

function probeCycle(b: Bbr, s: Sample, now: number): void {
	if (!b.filled || adaptLongTerm(b, s) || !inCycle(b)) return;
	if (b.state === "refill") {
		if (!b.roundStart) return;
		b.checkLoss = true;
		startUp(b, s);
	} else if (b.state === "up") {
		if (!timeToGoDown(b, s)) return;
		b.tooHigh = false;
		startDown(b, now);
	} else {
		// as often as Reno would have a loss, at the latest after 2 to 3 s [5.3.3.8]
		const rounds = Math.min(targetInFlight(b) / b.c.mss, 63);
		if (now > b.cycleAt + b.wait || b.roundsSinceUp >= rounds) startRefill(b);
		else if (b.state === "down" && b.c.inFlight <= withHeadroom(b) && b.c.inFlight <= inFlightFor(b, 1, b.maxBw)) enter(b, "cruise");
	}
}

/** Gives true when it has changed the state. */
function adaptLongTerm(b: Bbr, s: Sample): boolean {
	if (b.stopping && b.roundStart) {
		b.checkLoss = false;
		b.stopping = false;
		if (inCycle(b) && !s.appLimited) b.cycle++;
		if (inCycle(b) && b.careful && !b.tooHigh) {
			startRefill(b);
			return true;
		}
	}
	if (lossTooHigh(s.inFlight, s.lost) || b.longInFlight === Infinity) return false;
	b.longInFlight = Math.max(b.longInFlight, s.inFlight);
	if (b.state === "up") probeUpward(b, s);
	return false;
}

function probeUpward(b: Bbr, s: Sample): void {
	if (!b.c.windowLimited || b.window < b.longInFlight) return; // the bound is not used, no reason to raise it
	b.upAcked += s.acked;
	if (b.upAcked >= b.upStep) {
		const steps = Math.floor(b.upAcked / b.upStep);
		b.upAcked -= steps * b.upStep;
		b.longInFlight += steps * b.c.mss;
	}
	if (b.roundStart) raiseStep(b);
}

function timeToGoDown(b: Bbr, s: Sample): boolean {
	if (b.tooHigh && b.c.inFlight >= b.longInFlight) {
		b.careful = true;
		return true;
	}
	if (b.c.windowLimited && b.window >= b.longInFlight) resetFull(b, s.rate);
	else if (b.full) return true;
	return false;
}

/** Leaves some room for others in the buffer of the slowest link. */
const withHeadroom = (b: Bbr) => (b.longInFlight === Infinity ? Infinity : Math.max(b.longInFlight - Math.max(b.c.mss, HEADROOM * b.longInFlight), 4 * b.c.mss));

// ---- losses [5.5.10]

function onLost(b: Bbr, m: Mark, now: number): void {
	if (!b.lossInRound) {
		b.lossRoundEnd = b.c.delivered;
		saveState(b);
	}
	b.lossInRound = true;
	b.lossEvents++;
	if (!b.checkLoss) return; // not sent while probing for more
	const lost = b.c.lost - m.lost;
	if (!lossTooHigh(m.inFlight, lost)) return;
	b.tooHigh = true;
	b.checkLoss = false; // once for each probe
	if (!m.appLimited) {
		// at how much in flight the losses went over the limit
		const [before, lostBefore] = [m.inFlight - m.size, lost - m.size];
		const at = before + (LOSS_LIMIT * before - lostBefore) / (1 - LOSS_LIMIT);
		b.longInFlight = Math.max(at, targetInFlight(b) * BETA);
	}
	if (b.state !== "up") return;
	b.undo.state = "up";
	startDown(b, now);
}

function saveState(b: Bbr): void {
	b.priorWindow = !b.c.recovering && b.state !== "rtt" ? b.window : Math.max(b.priorWindow, b.window);
	b.undo = { shortBw: b.shortBw, shortInFlight: b.shortInFlight, longInFlight: b.longInFlight };
}

const restoreWindow = (b: Bbr) => (b.window = Math.max(b.window, b.priorWindow));

/** The packets were late, not lost: back to what was known before [5.5.11.2]. */
function onSpurious(b: Bbr, _now: number): void {
	const u = b.undo;
	restoreWindow(b);
	b.lossInRound = false;
	b.lossEvents = 0;
	resetFull(b);
	b.shortBw = Math.max(b.shortBw, u.shortBw);
	b.shortInFlight = Math.max(b.shortInFlight, u.shortInFlight);
	b.longInFlight = Math.max(b.longInFlight, u.longInFlight);
	if (u.state === "startup" && b.state !== "startup") {
		b.filled = false;
		if (b.state !== "rtt") enter(b, "startup");
	} else if (u.state === "up" && b.state !== "up" && b.state !== "rtt") startRefill(b);
	u.state = undefined;
}

// ---- probing for the shortest round trip [5.3.4]: every 10 s half as much in flight

function checkProbeRtt(b: Bbr, s: Sample, now: number): void {
	if (b.state !== "rtt" && b.rttExpired && !b.idleRestart) {
		saveWindow(b);
		enter(b, "rtt");
		b.rttDoneAt = 0;
		b.stopping = true;
		startRound(b);
	}
	if (b.state === "rtt") {
		b.c.appLimited = Math.max(b.c.delivered + b.c.inFlight, 1); // these rates say nothing
		if (!b.rttDoneAt && b.c.inFlight <= probeRttWindow(b)) {
			b.rttDoneAt = now + RTT_PROBE_MS;
			b.rttRoundDone = false;
			startRound(b);
		} else if (b.rttDoneAt) {
			if (b.roundStart) b.rttRoundDone = true;
			if (b.rttRoundDone) endProbeRtt(b, now);
		}
	}
	if (s.delivered > 0) b.idleRestart = false;
}

const saveWindow = (b: Bbr) => (b.priorWindow = b.c.recovering ? Math.max(b.priorWindow, b.window) : b.window);

function endProbeRtt(b: Bbr, now: number): void {
	if (!b.rttDoneAt || now <= b.rttDoneAt) return;
	b.minRttAt = now;
	restoreWindow(b);
	resetShortTerm(b);
	if (!b.filled) return enter(b, "startup");
	startDown(b, now);
	enter(b, "cruise");
}

function afterIdle(b: Bbr, now: number): void {
	if (b.c.inFlight > 0 || !b.c.appLimited) return;
	b.idleRestart = true;
	b.extraSince = now;
	if (inCycle(b)) setRate(b, 1);
	else if (b.state === "rtt") endProbeRtt(b, now);
}

// ---- what comes out: rate and window [5.6]

function bdpTimes(b: Bbr, gain: number, bw = b.bw): number {
	if (b.minRtt === Infinity) return firstWindow(b.c.mss);
	if (bw === b.bw) b.bdp = bw * b.minRtt; // not for the question about the largest bandwidth
	return gain * bw * b.minRtt;
}

/** What is sent at once: 1 ms at this rate, at least 2 packets, at most 64 KB. */
const quantum = (b: Bbr) => Math.max(Math.min(b.rate, 65_536), 2 * b.c.mss);
const atLeast = (b: Bbr, n: number) => Math.max(n, quantum(b), 4 * b.c.mss) + (b.state === "up" ? 2 * b.c.mss : 0);
const inFlightFor = (b: Bbr, gain: number, bw?: number) => atLeast(b, bdpTimes(b, gain, bw));
const targetInFlight = (b: Bbr) => Math.min(b.bdp, b.window);
const probeRttWindow = (b: Bbr) => Math.max(Math.min(bdpTimes(b, GAINS.rtt[1]), b.rttWindow), 4 * b.c.mss);

function setRate(b: Bbr, gain: number): void {
	const rate = gain * b.bw * 0.99;
	if (b.filled || rate > b.rate) b.rate = rate;
}

function setWindow(b: Bbr, s: Sample): void {
	const max = atLeast(b, bdpTimes(b, GAINS[b.state][1]) + b.extra);
	if (b.filled) b.window = Math.min(b.window + s.acked, max);
	else if (b.window < max || b.c.delivered < firstWindow(b.c.mss)) b.window += s.acked;
	b.window = Math.max(b.window, 4 * b.c.mss);
	if (b.state === "rtt") b.window = Math.min(b.window, probeRttWindow(b));
	// the bounds from losses [5.6.4.7]
	let cap = b.state === "rtt" || b.state === "cruise" ? withHeadroom(b) : inCycle(b) ? b.longInFlight : Infinity;
	cap = Math.max(Math.min(cap, b.shortInFlight), 4 * b.c.mss);
	b.window = Math.min(b.window, cap);
}
