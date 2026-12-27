/**
 * Connection manager of a running node (SPEC 12.1, PLANUNG VM1–VM3, VM6, VM16, VM21; step
 * 4f.2): all connections of the node go into one pool (5.2, a direct one before one over a
 * relay); `nodeConnect` returns the preferred connection to a peer or dials it once, also
 * when several ask at the same time; `nodeCall` calls over it and repeats after `421`.
 * Over a relay it reuses an open connection to the relay (VM6c). Without an open connection
 * it collects addresses from all sources and dials them in the race with supply (4f.3,
 * `discover.ts`). After a failed setup it waits per peer, 1 s doubled up to 5 min ±20 %,
 * and answers `backoff` without network traffic until then, unless there are new hints
 * (4f.4, VM8). Kept peers (4f.5, VM9, VM10) are set up at once, held with `node.conn.hold`
 * and set up again after a loss: after 1 s ±20 %, at once when the other node ends, after a failure
 * when the waiting time is over. Over a relay the initiator starts hole punching by itself
 * (4f.6, VM7); after a failure it waits 30 min, doubled up to 24 h (`punch-wait.ts`).
 *
 * Same in Go (`connmgr.go`) and Rust (`connmgr.rs`).
 */
import { fromHex, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { backoffDelay, backoffError, BACKOFF_MIN_MS, repeatPause, withJitter } from "./dial-limits.ts";
import { type DialJoin, joinDial } from "./discover.ts";
import { openHold, type Hold } from "./hold.ts";
import { alligatorError, isAlligatorError } from "./errors.ts";
import { relayReason } from "./guests.ts";
import type { PeerId } from "./identity.ts";
import { createPool, poolAdd, poolAll, poolConns, poolPeek, probeConn, relayedConn, type Pool } from "./pool.ts";
import { monotonicNow } from "./clock.ts";
import { PUNCH_WAIT_CHANGED_MS, punchFailed, punchNetChanged, punchRetryIn, punchSucceeded, type PunchWait } from "./punch-wait.ts";
import { appCalls } from "./goaway.ts";
import { abortReason, remoteDescription } from "./rpc-outbound.ts";
import { type CallError, callError, GOAWAY, goawayRpc, goingAway, invokeName, isCallError, remoteManifest, type RpcConn } from "./rpc.ts";

/** State of a peer as `onPeer` reports it (PLANUNG, states of the connection manager). */
export type PeerState = "idle" | "connecting" | "direct" | "relayed" | "punching" | "backoff" | "closing";

/** Options of `nodeConnect` and `nodeCall`. */
export type ConnectOptions = {
	/** Addresses as hints of the application (e.g. from a ticket), dialed first. */
	addrs?: Uint8Array[];
	signal?: AbortSignal;
	/** Deadline for the whole setup; default 15 s (VM-F9). */
	timeoutMs?: number;
};

/** Default deadline for setting up a connection (VM3). */
export const CONNECT_TIMEOUT_MS = 15_000;
/** How long closing the node waits for open calls (state table: end of the node). */
export const CLOSE_NODE_WAIT_MS = 2_000;
/** How often `managerDrain` looks for running calls. */
const DRAIN_TICK_MS = 20;

/**
 * How the manager dials: `search` asks all sources (VM4), off with `"connect": false`
 * (VM19); `slot`: each attempt takes a place among `limits.dials` (VM17). Dialing a relay has
 * neither: an attempt over it already holds a place, and so do others that wait for the relay.
 */
export type DialHow = {
	search: boolean;
	slot: boolean;
	/** Hints of callers that join the running dial. */
	join?: DialJoin;
	/** Aborted once an attempt over this peer, a relay, waits for the running dial: it needs no places any more. */
	waive?: AbortSignal;
};

export type Manager = {
	pool: Pool;
	/**
	 * Dials the hints and, with `how.search`, the addresses of all sources (VM4), and adds the
	 * connection (with `managerAdd`).
	 */
	dial: (peer: PeerId, hints: Uint8Array[], signal: AbortSignal, how: DialHow) => Promise<RpcConn>;
	onPeer?: (peer: PeerId, state: PeerState) => void;
	/** last reported state per peer (hex); missing = idle */
	states: Map<string, PeerState>;
	/** connections to relays used for relaying, with the number of inner ones (VM6c) */
	outer: Map<RpcConn, { inner: number; own: boolean }>;
	/** waiting time per peer (hex) after a failed setup (VM8) */
	backoff: Map<string, Backoff>;
	/** how others join a running dial, per peer (hex) */
	joins: Map<string, { join?: DialJoin; hints: Uint8Array[]; waive: AbortController }>;
	/** clock and random of the waiting times (VM20) */
	now: () => number;
	random: () => number;
	/** `seq` of the peer's record in the address book, if any (a newer one lifts the waiting time) */
	seqOf: (peer: PeerId) => number | undefined;
	/** Search addresses (VM4); off with `"connect": false`: only the application's hints (VM19). */
	search: boolean;
	/** kept peers by peer ID (hex), in the order of `connect.keep` (VM9) */
	keep: Map<string, Kept>;
	/** addresses by peer ID (hex) from the tickets in node.json: `connect.keep` (VM9), `peers` (11.4) */
	tickets: Map<string, Uint8Array[]>;
	/**
	 * Hole punching over a relayed connection (`nodeHolePunch`); missing without
	 * `"nat": {"punch": true}` and `"connect": {"punch": true}` (VM7).
	 */
	punch?: (relayed: RpcConn, signal: AbortSignal) => Promise<RpcConn>;
	/** Why a peer may not let this node in: no token for it, or one that has ended (PLANUNG SA3). */
	noToken?: (peer: PeerId) => Promise<string | undefined>;
	/** waiting times of hole punching per peer (hex) after failures (VM7) */
	punchWaits: Map<string, PunchWait>;
	/** when the network changed last (NW3) */
	netChanged: number;
	/** running hole punchings per peer (hex) and the timers of kept peers for the next one */
	punching: Map<string, AbortController>;
	punchTimers: Map<string, ReturnType<typeof setTimeout>>;
	/** The node ends (`managerDrain`): kept peers are not set up again. */
	ending?: boolean;
};

/**
 * A kept peer (VM9): its hints (from tickets), the hold on its preferred connection (VM10)
 * and a pending new setup after a loss.
 */
export type Kept = {
	peer: PeerId;
	hints: Uint8Array[];
	hold?: Hold;
	retry?: ReturnType<typeof setTimeout>;
	lost?: boolean;
	/**
	 * When the connection was set up that ended here last without `$goaway`. The other side may not know
	 * yet and refuse a new one as a duplicate (NW5).
	 */
	gone?: number;
	refused?: boolean;
};

/**
 * Waiting time of a peer (VM8): failures in a row, until when, what was known then, and what a
 * relay said at the last attempt (RF17).
 */
export type Backoff = { failures: number; until: number; hints: Set<string>; seq?: number; reason?: string; timer?: ReturnType<typeof setTimeout> };

export type ManagerOptions = { onPeer?: Manager["onPeer"]; now?: () => number; random?: () => number; seqOf?: Manager["seqOf"]; search?: boolean; noToken?: Manager["noToken"]; punch?: Manager["punch"] };

export function createManager(self: PeerId, dial: Manager["dial"], o: ManagerOptions = {}): Manager {
	const pool = createPool(self, () => Promise.reject(alligatorError("unreachable", "no address")));
	return {
		pool,
		dial,
		onPeer: o.onPeer,
		states: new Map(),
		outer: new Map(),
		backoff: new Map(),
		joins: new Map(),
		// waiting times with a monotonic clock: setting the system clock back does not stretch them (CI13)
		now: o.now ?? monotonicNow,
		random: o.random ?? Math.random,
		seqOf: o.seqOf ?? (() => undefined),
		search: o.search ?? true,
		...(o.punch ? { punch: o.punch } : {}),
		...(o.noToken ? { noToken: o.noToken } : {}),
		punchWaits: new Map(),
		netChanged: Number.NEGATIVE_INFINITY,
		punching: new Map(),
		punchTimers: new Map(),
		keep: new Map(),
		tickets: new Map(),
	};
}

/** The running waiting time of a peer, if any. */
function waiting(m: Manager, key: string): Backoff | undefined {
	const b = m.backoff.get(key);
	return b && m.now() < b.until ? b : undefined;
}

/** After a failed setup: wait twice as long as last time (VM8); `reason`: what a relay said (RF17). */
function failed(m: Manager, peer: PeerId, hints: Uint8Array[], reason?: string): void {
	const key = toHex(peer);
	const old = m.backoff.get(key);
	clearTimeout(old?.timer);
	const failures = (old?.failures ?? 0) + 1;
	const delay = backoffDelay(failures, m.random);
	const seq = m.seqOf(peer);
	const b: Backoff = { failures, until: m.now() + delay, hints: new Set([...(old?.hints ?? []), ...hints.map(toHex)]), ...(seq !== undefined ? { seq } : {}), ...(reason !== undefined ? { reason } : {}) };
	// report idle once the waiting time is over (without kept peers nothing else happens); a
	// timer that comes before it by the clock (set back, CI13) waits for the rest
	const fire = () => {
		const left = b.until - m.now();
		if (left <= 0 || m.backoff.get(key) !== b) return report(m, peer);
		b.timer = setTimeout(fire, left + 1);
		b.timer.unref?.();
	};
	b.timer = setTimeout(fire, delay + 1);
	b.timer.unref?.();
	m.backoff.set(key, b);
}

/** A connection to the peer came about: the next failure waits 1 s again (VM8). */
function succeeded(m: Manager, key: string): void {
	clearTimeout(m.backoff.get(key)?.timer);
	m.backoff.delete(key);
}

/** What the node keeps about failed setups with a peer (VM8) and failed hole punchings (VM7), each in a row. */
export type Attempts = { dial: number; punch: number; addrs: Uint8Array[] };

/** Failed attempts with a peer and the addresses tried, for access (13.4); `undefined` without any. */
export function managerAttempts(m: Manager, peer: PeerId): Attempts | undefined {
	const b = m.backoff.get(toHex(peer));
	const w = m.punchWaits.get(toHex(peer));
	return b || w ? { dial: b?.failures ?? 0, punch: w?.failures ?? 0, addrs: [...(b?.hints ?? [])].sort().map(fromHex) } : undefined;
}

/**
 * Forgets the failed attempts with a peer (deletion, 13.4); `false` without any. The next one
 * waits as after a first failure; a kept peer is set up again at once.
 */
export function managerForget(m: Manager, peer: PeerId): boolean {
	const key = toHex(peer);
	if (!managerAttempts(m, peer)) return false;
	succeeded(m, key);
	punchSucceeded(m.punchWaits, key);
	report(m, peer);
	return true;
}

/** New hints lift a running waiting time: an address not known before or a newer record (VM8). */
function newHints(m: Manager, peer: PeerId, b: Backoff, hints: Uint8Array[]): boolean {
	if (hints.some((a) => !b.hints.has(toHex(a)))) return true;
	const seq = m.seqOf(peer);
	return seq !== undefined && (b.seq === undefined || seq > b.seq);
}

/** The state of a peer from the pool. */
export function peerState(m: Manager, peer: PeerId): PeerState {
	const best = poolPeek(m.pool, peer);
	if (best) return !relayedConn(best) ? "direct" : m.punching.has(toHex(peer)) ? "punching" : "relayed";
	if (m.pool.dialing.has(toHex(peer))) return "connecting";
	if (poolConns(m.pool, peer).length) return "closing";
	return waiting(m, toHex(peer)) ? "backoff" : "idle";
}

/** Reports a changed state to `onPeer`; a kept peer looks whether it must act. */
function report(m: Manager, peer: PeerId): void {
	const key = toHex(peer);
	const k = m.keep.get(key);
	if (k) queueMicrotask(() => keepTick(m, k));
	const s = peerState(m, peer);
	if ((m.states.get(key) ?? "idle") === s) return;
	if (s === "idle") m.states.delete(key);
	else m.states.set(key, s);
	m.onPeer?.(peer, s);
}

/** Adds a connection of the node (incoming, own, over a relay; VM1). */
export function managerAdd(m: Manager, c: RpcConn): void {
	const peer = c.peer;
	if (!peer) return;
	if (probeConn(c)) return poolAdd(m.pool, c); // only so that it closes with the node
	c.onGoingAway = () => queueMicrotask(() => report(m, peer));
	succeeded(m, toHex(peer));
	poolAdd(m.pool, c);
	report(m, peer);
	if (!c.sc.initiator) void c.live.then(() => report(m, peer)); // it may be preferred from now on (5.2)
	void c.done.then(() => report(m, peer));
	if (relayedConn(c)) queueMicrotask(() => autoPunch(m, peer));
}

/**
 * Hole punching by itself (VM7): the preferred connection runs over a relay, this node is
 * its initiator (only A starts, 12.4), punching is on and the other side offers
 * `node.nat.punch`, and no waiting time runs. Success: the direct connection is preferred and
 * the relayed one goes away (`$goaway` 4, by the pool). Failure: 30 min, doubled up to 24 h;
 * a kept peer then tries again by itself, others at their next relayed connection.
 */
export function autoPunch(m: Manager, peer: PeerId): void {
	const key = toHex(peer);
	const best = poolPeek(m.pool, peer);
	if (!m.punch || m.pool.closed || m.punching.has(key) || !best || !relayedConn(best) || !best.sc.initiator) return;
	const left = punchRetryIn(m.punchWaits, key, m.now());
	if (left > 0) {
		// a kept peer tries once the waiting time is over, also after a timer that came early (CI13)
		if (m.keep.has(key)) punchLater(m, peer, left);
		return;
	}
	const punch = m.punch;
	const ac = new AbortController();
	m.punching.set(key, ac);
	report(m, peer);
	void (async () => {
		try {
			const manifest = await remoteManifest(best, ac.signal);
			if (!manifest.some((x) => x.name === "node.nat.punch")) return; // not offered: no failure
			await punch(best, ac.signal);
			punchSucceeded(m.punchWaits, key);
		} catch {
			// the relayed connection went away meanwhile: no failure of the hole punching
			if (ac.signal.aborted || m.pool.closed || best.closed || goingAway(best)) return;
			const delay = punchFailed(m.punchWaits, key, m.now(), m.netChanged);
			// a kept peer that stays relayed tries again by itself once the waiting time is over, any
			// peer after the short one that follows a network change (NW3)
			if (m.keep.has(key) || delay === PUNCH_WAIT_CHANGED_MS) punchLater(m, peer, delay);
		} finally {
			m.punching.delete(key);
			report(m, peer);
		}
	})();
}

/** The next hole punching of a kept peer after `ms`. */
function punchLater(m: Manager, peer: PeerId, ms: number): void {
	const key = toHex(peer);
	clearTimeout(m.punchTimers.get(key));
	const t = setTimeout(() => {
		m.punchTimers.delete(key);
		autoPunch(m, peer);
	}, ms + 1);
	t.unref?.();
	m.punchTimers.set(key, t);
}

/**
 * The node's network changed (VM14): every waiting time ends (VM8, VM7), kept peers are set
 * up anew at once, also next to an open connection (5.2 keeps the newer one, the open one
 * stays as long as it lives), and relayed connections try hole punching again. Returns the
 * parts reached: `keep`, `punch`.
 */
export function managerNetChanged(m: Manager): string[] {
	if (m.pool.closed) return [];
	const waited = [...m.backoff.keys()];
	for (const b of m.backoff.values()) clearTimeout(b.timer);
	m.backoff.clear();
	// a peer reported in `backoff` is idle now (kept ones go on below)
	for (const key of waited) if (!m.keep.has(key)) report(m, fromHex(key));
	for (const k of m.keep.values()) keepRenew(m, k);
	punchNetChanged(m.punchWaits);
	m.netChanged = m.now();
	for (const t of m.punchTimers.values()) clearTimeout(t);
	m.punchTimers.clear();
	for (const c of poolAll(m.pool)) if (c.peer && relayedConn(c)) autoPunch(m, c.peer);
	return [...(m.keep.size > 0 ? ["keep"] : []), ...(m.punch ? ["punch"] : [])];
}

/**
 * A kept peer after a network change: a new setup at once, without the 1 s after a loss; with
 * an open connection next to it. A failure there is no waiting time: the open one stays.
 */
function keepRenew(m: Manager, k: Kept): void {
	clearTimeout(k.retry);
	k.retry = undefined;
	if (k.hold?.conn.closed) {
		keepEnded(m, k, k.hold.conn); // from an address that is gone (NW2): not after 1 s
		k.hold.end();
		k.hold = undefined;
	}
	k.lost = k.refused = false;
	const key = toHex(k.peer);
	if (m.pool.dialing.has(key)) return;
	if (!poolPeek(m.pool, k.peer)) return keepTick(m, k);
	const j = { hints: k.hints, waive: new AbortController() };
	m.joins.set(key, j);
	const p: Promise<RpcConn> = m.dial(k.peer, k.hints, AbortSignal.timeout(CONNECT_TIMEOUT_MS), { search: m.search, slot: true, waive: j.waive.signal }).finally(() => {
		if (m.pool.dialing.get(key) === p) m.pool.dialing.delete(key);
		if (m.joins.get(key) === j) m.joins.delete(key);
		// the open connection may have ended meanwhile: keepTick looks again
		report(m, k.peer);
	});
	m.pool.dialing.set(key, p);
	p.catch(() => {});
}

/**
 * The preferred connection to `peer`: an open one at once, otherwise it waits for a setup
 * already running or collects addresses and dials once (VM3). Fails with `unreachable` when
 * no source knows an address.
 */
export async function managerConnect(m: Manager, peer: PeerId, o: ConnectOptions = {}): Promise<RpcConn> {
	return connectWith(m, peer, { ...o, addrs: withTickets(m, peer, o.addrs) }, { search: m.search, slot: true });
}

/**
 * Adds the addresses of a ticket in node.json (`connect.keep`, `peers`) after those already
 * there: hints of every connection to `peer`.
 */
export function managerTicket(m: Manager, peer: PeerId, addrs: Uint8Array[]): void {
	m.tickets.set(toHex(peer), addNew(m.tickets.get(toHex(peer)) ?? [], addrs));
}

/** The given hints and after them those from the tickets in node.json, each once. */
function withTickets(m: Manager, peer: PeerId, hints: Uint8Array[] = []): Uint8Array[] {
	return addNew(hints, m.tickets.get(toHex(peer)) ?? []);
}

/** `list` and after it the addresses of `more` that it does not have. */
function addNew(list: Uint8Array[], more: Uint8Array[]): Uint8Array[] {
	const seen = new Set(list.map(toHex));
	return [...list, ...more.filter((a) => !seen.has(toHex(a)))];
}

/**
 * Keeps `peer` connected (VM9): sets it up now and holds it; after a loss again, without
 * anyone asking. Its hints are the addresses of its tickets (`managerTicket`).
 */
export function managerKeep(m: Manager, peer: PeerId): void {
	const key = toHex(peer);
	if (m.keep.has(key)) return;
	const k: Kept = { peer, hints: withTickets(m, peer) };
	m.keep.set(key, k);
	keepTick(m, k);
}

/** Is `peer` a kept peer (VM18, `keep` in `admin.peers`)? */
export function managerKept(m: Manager, peer: PeerId): boolean {
	return m.keep.has(toHex(peer));
}

/** State of the kept peers for `admin.status` (VM18): peer, state, seconds until the next try. */
export function managerKeepStatus(m: Manager): Array<{ peer: PeerId; state: PeerState; retryInS?: number }> {
	return [...m.keep.values()].map((k) => {
		const state = peerState(m, k.peer);
		const b = state === "backoff" ? waiting(m, toHex(k.peer)) : undefined;
		return { peer: k.peer, state, ...(b ? { retryInS: Math.ceil((b.until - m.now()) / 1000) } : {}) };
	});
}

/**
 * What a kept peer needs now: a hold on its preferred connection, or a new setup. After a
 * loss without `$goaway` or an idle close it waits 1 s ±20 % (state table), after a failure
 * or a `$goaway` for a limit until the waiting time is over (the timer of `failed` reports
 * then).
 */
function keepTick(m: Manager, k: Kept): void {
	if (m.pool.closed || m.ending || m.keep.get(toHex(k.peer)) !== k) return;
	const best = poolPeek(m.pool, k.peer);
	if (best) {
		if (k.hold?.conn !== best) {
			k.hold?.end();
			k.hold = openHold(best);
		}
		return;
	}
	if (k.hold) {
		// The held connection ended and no other one is there. Again after 1 s ±20 %, also when
		// the other side takes it for a duplicate of one that is gone here (4f.8), but at once
		// when the other node ends. A limit of the other side counts as a failure with a
		// waiting time, else a peer that closes at once would be dialed without pause.
		const c = k.hold.conn;
		if (c.closed || goingAway(c)) {
			keepEnded(m, k, c);
			k.hold.end();
			k.hold = undefined;
		}
	}
	const key = toHex(k.peer);
	if (m.pool.dialing.has(key) || k.retry || waiting(m, key)) return;
	if (k.lost) {
		const left = k.refused && k.gone !== undefined ? k.gone + m.pool.replaceAfterMs + BACKOFF_MIN_MS - monotonicNow() : 0;
		k.lost = k.refused = false;
		k.retry = setTimeout(() => {
			k.retry = undefined;
			keepTick(m, k);
		}, Math.max(withJitter(BACKOFF_MIN_MS, m.random), left));
		k.retry.unref?.();
		return;
	}
	connectWith(m, k.peer, { addrs: k.hints }, { search: m.search, slot: true }).then(
		(c) => {
			if (k.hold || poolPeek(m.pool, k.peer)) return;
			keepEnded(m, k, c); // refused before it was held
			queueMicrotask(() => keepTick(m, k));
		},
		() => {
			// no waiting time from this failure (e.g. `limit`): try again in 1 s ±20 %
			if (!waiting(m, key)) k.lost = true;
			queueMicrotask(() => keepTick(m, k));
		},
	);
}

/**
 * The connection `c` of a kept peer has ended or goes away. If the other side refuses `c` as a duplicate
 * while there is none here, it still counts on the one that ended here without `$goaway`, e.g. from an
 * address that is gone. It gives that up for a connection newer by `replaceAfterMs` (5.2): trying again
 * earlier is of no use (NW5).
 */
function keepEnded(m: Manager, k: Kept, c: RpcConn): void {
	const reason = c.goawayRecv ?? c.goawaySent;
	if (reason === GOAWAY.limit) return failed(m, k.peer, k.hints);
	k.lost = reason !== GOAWAY.end;
	k.refused = reason === GOAWAY.duplicate || reason === GOAWAY.direct;
	if (reason === undefined) k.gone = c.opened;
}

async function connectWith(m: Manager, peer: PeerId, o: ConnectOptions, how: DialHow): Promise<RpcConn> {
	if (m.pool.closed) throw alligatorError("closed", "the node is closed");
	const have = poolPeek(m.pool, peer);
	if (have) return have;
	const key = toHex(peer);
	let p = m.pool.dialing.get(key);
	if (!p) {
		const hints = o.addrs ?? [];
		const b = waiting(m, key);
		// during a waiting time: an error at once, without network traffic (VM3, VM8)
		if (b && !newHints(m, peer, b, hints)) throw backoffError(b.until - m.now(), b.reason);
		if (b) succeeded(m, key); // new hints: back to 1 s
		const signal = AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? CONNECT_TIMEOUT_MS), ...(o.signal ? [o.signal] : [])]);
		const j = { join: { queued: [] } as DialJoin, hints, waive: new AbortController() };
		m.joins.set(key, j);
		p = m.dial(peer, hints, signal, { ...how, join: j.join, waive: j.waive.signal }).then(
			(c) => c,
			(e: unknown) => {
				// aborted by the caller: no failure of the peer
				if (!o.signal?.aborted && !m.pool.closed && !isAlligatorError(e, "limit")) failed(m, peer, j.hints, relayReason(e));
				throw e;
			},
		).finally(() => {
			m.pool.dialing.delete(key);
			m.joins.delete(key);
			report(m, peer);
		});
		m.pool.dialing.set(key, p);
		report(m, peer);
	} else {
		const j = m.joins.get(key);
		// a dial runs already, perhaps at an address that never answers: these join it
		if (j?.join && o.addrs?.length) {
			j.hints = addNew(j.hints, o.addrs);
			joinDial(j.join, o.addrs);
		}
		// whoever waits here holds a place: the dial must not wait for one itself (4f.9, finding 5)
		if (!how.slot) j?.waive.abort();
	}
	const c = await p;
	return poolPeek(m.pool, peer) ?? c; // meanwhile another one may be preferred
}

/** Waits `ms`; false when `signal` aborts before. */
function pauseFor(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
	return new Promise((resolve) => {
		if (signal?.aborted) return resolve(false);
		const done = (full: boolean) => {
			clearTimeout(t);
			signal?.removeEventListener("abort", onAbort);
			resolve(full);
		};
		const onAbort = () => done(false);
		const t = setTimeout(() => done(true), ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * Calls `name` at `peer` (VM16): after `421` again and again, see `callRepeating`. If the connection
 * was lost (`502`), the handler may have run; then once more if `$describe` says that this does no
 * harm (`"idempotent": true`). Not if the peer probably never let this side in: it would only wait
 * for the same end again.
 */
export async function managerCall(m: Manager, peer: PeerId, name: string, args: Value[] = [], o: ConnectOptions = {}): Promise<Value> {
	const over: { conn?: RpcConn } = {};
	try {
		return await callRepeating(m, peer, name, args, o, over);
	} catch (e) {
		if (isCallError(e, CODE.forbidden)) throw await withReason(m, peer, e);
		if (!isCallError(e, CODE.connectionLost) || !over.conn) throw e;
		if (!wasLetIn(over.conn.answered, over.conn.known, monotonicNow() - over.conn.opened)) throw await withReason(m, peer, e);
		if (!(await mayRunTwice(m, peer, name, o, over.conn))) throw e;
	}
	return callRepeating(m, peer, name, args, o, over);
}

/** The same error, and why, if this node has no token for the peer or none that still holds (PLANUNG SA3). */
async function withReason(m: Manager, peer: PeerId, e: CallError): Promise<CallError> {
	const why = e.callMessage ? undefined : await m.noToken?.(peer).catch(() => undefined);
	return why ? callError(e.callCode, why) : e;
}

/** A connection that ended sooner did not end because the peer does not let this side in: `admissionS` is 10 s by default. */
const LOST_SOON_MS = 5_000;
/** One that was open for longer neither: `admissionS` is at most 60 s (11.4). */
const LOST_LATE_MS = 60_000;

/**
 * Had the peer let this side in over a lost connection (8.10)? Surely if it answered a call. If its
 * manifest came from the cache of the node, that answer is missing, but it has let this side in
 * before; then the time tells whether this was the end of its deadline.
 */
export function wasLetIn(answered: boolean, known: boolean, openMs: number): boolean {
	return answered || (known && (openMs < LOST_SOON_MS || openMs > LOST_LATE_MS));
}

/**
 * Does no harm come from running `name` twice? `$describe` says so: that of the lost connection if
 * it is known, otherwise asked over the next one, within the deadline for a setup.
 */
async function mayRunTwice(m: Manager, peer: PeerId, name: string, o: ConnectOptions, lost: RpcConn): Promise<boolean> {
	const deadline = AbortSignal.timeout(o.timeoutMs ?? CONNECT_TIMEOUT_MS);
	const signal = o.signal ? AbortSignal.any([o.signal, deadline]) : deadline;
	const says = async (c: RpcConn) => ((await remoteDescription(c, name, signal)) as { idempotent?: Value } | undefined)?.idempotent === true;
	try {
		return await says(lost).catch(async () => says(await managerConnect(m, peer, { ...o, signal })));
	} catch {
		if (o.signal?.aborted) throw abortReason(o.signal);
		return false;
	}
}

/**
 * Calls `name` at `peer` over the preferred connection (VM16), after `421` again over another one:
 * the handler surely did not run. At once the first time, then with growing pauses, until the
 * deadline for a setup has passed since the first `421` (QU4zzj): with several connections at the
 * same time the next one may be closing too. Those that are closing still count for
 * `connectionsPerPeer` (9.2), so the own `limit` ends the repeating only at the deadline. `over`
 * tells which connection was the last one.
 */
async function callRepeating(m: Manager, peer: PeerId, name: string, args: Value[], o: ConnectOptions, over: { conn?: RpcConn }): Promise<Value> {
	let end = 0;
	for (let n = 1; ; n++) {
		try {
			over.conn = await managerConnect(m, peer, o);
			return await invokeName(over.conn, name, args, o.signal);
		} catch (e) {
			if (!isCallError(e, CODE.goingAway) && !(n > 1 && isAlligatorError(e, "limit"))) throw e;
			const now = performance.now();
			if (n === 1) end = now + (o.timeoutMs ?? CONNECT_TIMEOUT_MS);
			else if (now >= end) throw e;
			const pause = Math.min(repeatPause(n, m.random), end - now);
			if (pause > 0 && !(await pauseFor(pause, o.signal))) throw abortReason(o.signal);
		}
	}
}

/**
 * A connection to a relay for dialing over it (VM6c): an open one of the node or a new one, at one
 * of its addresses. A new one closes gently when its last inner connection ends; an existing one stays.
 */
export async function managerRelay(m: Manager, bases: Uint8Array[], relay: PeerId, signal: AbortSignal): Promise<{ conn: RpcConn; release: () => void }> {
	const had = poolPeek(m.pool, relay);
	// the relay at its addresses, without searching and without a place of its own (VM6c, VM17)
	const conn = await connectWith(m, relay, { addrs: bases, signal }, { search: false, slot: false });
	let e = m.outer.get(conn);
	if (!e) {
		const entry = { inner: 0, own: had !== conn };
		m.outer.set(conn, entry);
		e = entry;
		void conn.done.then(() => m.outer.get(conn) === entry && m.outer.delete(conn));
	}
	const entry = e;
	entry.inner++;
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		entry.inner--;
		if (entry.inner === 0 && entry.own) {
			m.outer.delete(conn);
			void goawayRpc(conn, GOAWAY.end);
		}
	};
	return { conn, release };
}

/**
 * The first part of ending a node (SPEC 6.6, PLANUNG KP3): `$goaway` (0) on the accepted
 * connections, then it waits until no incoming call of the application runs anymore, at most
 * `waitMs`. Meanwhile the handlers may still call other nodes, over connections this node has
 * dialed or dials now; `managerClose` ends those. Resolves with the time that is left.
 */
export async function managerDrain(m: Manager, waitMs: number): Promise<number> {
	m.ending = true;
	const start = performance.now();
	for (;;) {
		const all = poolAll(m.pool);
		for (const c of all) if (!c.sc.initiator) void goawayRpc(c, GOAWAY.end);
		const left = waitMs - (performance.now() - start);
		if (left <= 0 || !all.some((c) => appCalls(c) > 0)) return left;
		await new Promise((r) => setTimeout(r, DRAIN_TICK_MS));
	}
}

/** Closes all connections gently: `$goaway` (0), at most `waitMs` and 2 s for open calls (VM12). */
export async function managerClose(m: Manager, waitMs = CLOSE_NODE_WAIT_MS): Promise<void> {
	const maxWaitMs = Math.min(Math.max(waitMs, 1), CLOSE_NODE_WAIT_MS);
	m.pool.closed = true;
	for (const b of m.backoff.values()) clearTimeout(b.timer);
	for (const k of m.keep.values()) {
		clearTimeout(k.retry);
		k.hold?.end();
	}
	for (const t of m.punchTimers.values()) clearTimeout(t);
	for (const ac of m.punching.values()) ac.abort();
	await Promise.all(poolAll(m.pool).map((c) => goawayRpc(c, GOAWAY.end, { maxWaitMs })));
}
