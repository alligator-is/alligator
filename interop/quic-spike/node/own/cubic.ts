/**
 * CUBIC (RFC 9438) with the recovery of RFC 9002, for comparison: what TCP does here. Without
 * HyStart++, so the start ends only with a loss.
 */
import { firstWindow, type Control, type Mark, type Path, type Sample } from "./control.ts";

const [C, BETA] = [0.4, 0.7];

export function startCubic(c: Path): Control {
	let window = firstWindow(c.mss);
	let threshold = Infinity;
	/** Window before the last loss, in packets; since when it grows again. */
	let [before, since, reno] = [0, 0, 0];
	/** As it was before the last recovery, in case nothing was lost (RFC 9438 4.9). */
	let undo = { window, threshold, before, since, reno };
	return {
		window: () => window,
		/** A little faster than one window for each round trip, twice at the start. */
		rate: () => ((window < threshold ? 2 : 1.25) * window) / (c.srtt || 1),
		onSend: () => {},
		onAck: (s: Sample, now: number) => {
			if (c.recovering || !c.windowLimited) return;
			if (window < threshold) {
				window += s.acked;
				return;
			}
			if (!since) {
				[since, reno] = [now, window / c.mss];
				before = Math.max(before, reno);
			}
			const packets = window / c.mss;
			const k = Math.cbrt((before - before * BETA) / C);
			const at = (t: number) => C * (t - k) ** 3 + before;
			const t = (now - since) / 1000;
			reno += ((3 * (1 - BETA)) / (1 + BETA)) * (s.acked / c.mss / packets);
			const target = Math.min(Math.max(at(t + c.srtt / 1000), packets), 1.5 * packets);
			const next = at(t) < reno ? reno : packets + ((target - packets) / packets) * (s.acked / c.mss);
			window = Math.max(window, next * c.mss);
		},
		onLost: (_m: Mark) => {},
		onRecovery: (begins: boolean) => {
			if (!begins) return;
			undo = { window, threshold, before, since, reno };
			const packets = window / c.mss;
			before = packets < before ? (packets * (1 + BETA)) / 2 : packets; // leave room for new ones
			window = Math.max(window * BETA, 2 * c.mss);
			threshold = window;
			since = 0;
		},
		onCollapse: () => {
			threshold = Math.max(window * BETA, 2 * c.mss);
			window = 2 * c.mss;
			since = 0;
		},
		onSpurious: () => {
			if (window < undo.window) ({ window, threshold, before, since, reno } = undo);
		},
		state: () => (window < threshold ? "start" : "steady"),
	};
}
