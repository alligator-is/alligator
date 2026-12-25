/**
 * The rules of KCP in its fast mode, after the description of the project (README of
 * skywind3000/kcp): these are its rules in our protocol, not KCP itself. When something is sent
 * again is in EARLY; here is only how much may be on its way.
 */
import { firstWindow, type Control, type Path, type Sample, type Start } from "./control.ts";
import type { Rules } from "./loss.ts";

/** Again after two later ones have arrived, or after a waiting time that grows by half each time. */
export const EARLY: Rules = { threshold: 2, learns: false, ackDelay: 0, each: { least: 30, growth: 1.5 }, tick: 0 };
export const KCP: Rules = { ...EARLY, tick: 10 };

/** Packets on their way at most; KCP leaves that to the program. */
const WINDOW = 1024;

/** `nc=1`: always the whole window, whatever is lost. */
export const startCareless: Start = (c: Path): Control => ({
	window: () => WINDOW * c.mss,
	rate: () => Infinity,
	onSend: () => {},
	onAck: () => {},
	onLost: () => {},
	onRecovery: () => {},
	onCollapse: () => {},
	onSpurious: () => {},
	state: () => "whole window",
});

/** `nc=0`: with the slow start and the window of TCP (RFC 5681). */
export const startCareful: Start = (c: Path): Control => {
	let window = firstWindow(c.mss);
	let threshold = Infinity;
	return {
		...startCareless(c, 0),
		window: () => Math.min(window, WINDOW * c.mss),
		onAck: (s: Sample) => {
			if (c.recovering || !c.windowLimited) return;
			window += window < threshold ? s.acked : (c.mss * s.acked) / window;
		},
		onRecovery: (begins: boolean) => {
			if (begins) window = threshold = Math.max(c.inFlight / 2, 2 * c.mss);
		},
		onTimeout: () => {
			threshold = Math.max(window / 2, 2 * c.mss);
			window = c.mss;
		},
		state: () => (window < threshold ? "start" : "steady"),
	};
};
