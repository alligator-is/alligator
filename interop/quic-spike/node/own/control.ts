/** What decides how fast to send, and what it needs to know. Bytes, milliseconds, bytes per ms. */

/** The connection as the control sees it ("C." in the draft for BBR). */
export type Path = {
	/** Size of a full packet. */
	mss: number;
	inFlight: number;
	/** Bytes that arrived or were lost, since the beginning. */
	delivered: number;
	lost: number;
	deliveredAt: number;
	/** When the newest packet that arrived was sent. */
	firstSentAt: number;
	/** `delivered` at which the last packet sent without enough data arrives; 0: there is enough. */
	appLimited: number;
	srtt: number;
	/** Shortest round trip of the connection. */
	minRtt: number;
	/** The window was full at some point of the last round trip. */
	windowLimited: boolean;
	/** Between a loss and the arrival of a packet sent after it. */
	recovering: boolean;
};

/** What a packet remembers about the moment it was sent. */
export type Mark = { size: number; sentAt: number; delivered: number; deliveredAt: number; firstSentAt: number; appLimited: boolean; inFlight: number; lost: number };

/** What an acknowledgment says about the path, from the newest packet in it. */
export type Sample = {
	/** Bytes per ms; 0: the interval was too short to tell. */
	rate: number;
	appLimited: boolean;
	delivered: number;
	priorDelivered: number;
	/** In flight when the packet was sent, and lost since then. */
	inFlight: number;
	lost: number;
	acked: number;
	rtt: number;
};

export type Control = {
	window: () => number;
	/** Bytes per ms. */
	rate: () => number;
	onSend: (now: number) => void;
	onAck: (s: Sample, now: number) => void;
	onLost: (m: Mark, now: number) => void;
	/** A period of recovery begins or ends. */
	onRecovery: (begins: boolean, now: number) => void;
	/** Nothing arrived for several timeouts. */
	onCollapse: () => void;
	/** Only with a waiting time for each packet: one was over. */
	onTimeout?: () => void;
	/** A packet that counted as lost has arrived. */
	onSpurious: (now: number) => void;
	/** For tests and measurements. */
	state: () => string;
};

export type Start = (c: Path, now: number) => Control;

export const firstWindow = (mss: number) => Math.min(10 * mss, Math.max(14_720, 2 * mss));

/** The largest of the last values: newest at the end, each larger than those after it. */
export type Peaks = Array<{ at: number; value: number }>;

/** Adds a value, forgets those before `oldest` and gives the largest. */
export function peak(p: Peaks, at: number, value: number, oldest: number): number {
	while (p.length && p[p.length - 1].value <= value) p.pop();
	p.push({ at, value });
	while (p[0].at < oldest) p.shift();
	return p[0].value;
}
