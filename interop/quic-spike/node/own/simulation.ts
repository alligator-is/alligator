/**
 * A line in memory with a clock of its own, to test the controls: a sender that always has data (or
 * a given rate), a slowest link with a buffer, a round trip, and losses. Nothing here waits.
 */
import type { Start } from "./control.ts";
import { createRecovery, deadline, hasRoom, onAck, onDeadline, onFull, onIdle, onSent, type Recovery } from "./loss.ts";
import { addRange, type Ranges } from "./ranges.ts";

export type Line = {
	/** Bytes per ms of the slowest link; may change with the time. */
	rate: (now: number) => number;
	/** Bytes that fit into its buffer. */
	buffer: number;
	rtt: number;
	/** Is this packet lost on the way? */
	loses?: (now: number, n: number) => boolean;
	/** Extra delay of a packet: it is overtaken. */
	late?: (now: number, n: number) => number;
};

export type Flow = { r: Recovery; delivered: number; dropped: number; sent: number; queueSum: number; samples: number; states: Array<[at: number, state: string]> };

const SIZE = 1452;

/** Runs `ms` milliseconds with one sender for each control; `limit`: bytes per ms the program gives. */
export function simulate(line: Line, starts: Start[], ms: number, limit = Infinity): Flow[] {
	type Event = { at: number; f: (now: number) => void };
	const events: Event[] = [];
	const at = (time: number, f: (now: number) => void) => {
		let i = events.length;
		while (i > 0 && events[i - 1].at < time) i--; // the next one is at the end
		events.splice(i, 0, { at: time, f });
	};
	let freeAt = 0;
	const flows = starts.map((start): Flow => ({ r: createRecovery(SIZE, undefined, start, 0), delivered: 0, dropped: 0, sent: 0, queueSum: 0, samples: 0, states: [] }));
	flows.forEach((flow) => {
		const { r } = flow;
		const got: Ranges = [];
		let [nextAt, given, wakeAt, ackAt] = [0, 0, Infinity, 0];
		const send = (now: number) => {
			const n = r.base + r.sent.length;
			onSent(r, SIZE, now, { parts: [], again: [], ackTo: -1, probe: false });
			given += SIZE;
			flow.sent++;
			nextAt = Math.max(nextAt, now - 2) + SIZE / r.control.rate();
			const queue = Math.max(0, freeAt - now) * line.rate(now);
			flow.queueSum += queue;
			flow.samples++;
			if (queue + SIZE > line.buffer || line.loses?.(now, n)) return void flow.dropped++;
			freeAt = Math.max(freeAt, now) + SIZE / line.rate(now);
			at(freeAt + line.rtt / 2 + (line.late?.(now, n) ?? 0), (t) => {
				addRange(got, n, n + 1);
				flow.delivered += SIZE;
				if (ackAt > t) return; // one acknowledgment for what arrives in the same millisecond
				ackAt = t + 0.5;
				at(ackAt, () => {
					const ranges = got.slice(-64).map(([a, b]): [number, number] => [a, b]);
					at(ackAt + line.rtt / 2, (u) => {
						onAck(r, ranges, u);
						pump(u);
					});
				});
			});
		};
		const pump = (now: number) => {
			for (;;) {
				if (given + SIZE > limit * now) {
					if (hasRoom(r)) onIdle(r);
					break;
				}
				if (!hasRoom(r)) {
					onFull(r);
					break;
				}
				if (nextAt > now) break;
				send(now);
			}
			const state = r.control.state();
			if (flow.states.at(-1)?.[1] !== state) flow.states.push([now, state]);
			let next = deadline(r);
			if (hasRoom(r)) next = Math.min(next, given + SIZE > limit * now ? (given + SIZE) / limit : nextAt);
			next = Math.max(next, now + 1); // as the timers of Node.js
			if (next >= wakeAt && wakeAt > now) return;
			wakeAt = next;
			at(next, (t) => {
				if (wakeAt !== t) return;
				wakeAt = Infinity;
				if (t >= deadline(r)) {
					onDeadline(r, t);
					if (r.timeouts) send(t);
				}
				pump(t);
			});
		};
		at(0, pump);
	});
	for (let e = events.pop(); e && e.at <= ms; e = events.pop()) e.f(e.at);
	return flows;
}
