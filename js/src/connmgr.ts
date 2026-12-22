/**
 * Connection manager of a running node (SPEC 13.1, PLANUNG VM1–VM3, VM6, VM16, VM21; step
 * 4f.2): all connections of the node go into one pool (5.2, a direct one before one over a
 * relay); `nodeConnect` returns the preferred connection to a peer or dials it once, also
 * when several ask at the same time; `nodeCall` calls over it and tries once more on `421`.
 * Over a relay it reuses an open connection to the relay (VM6c). Without an open connection
 * it collects addresses from all sources and dials them in the race with supply (4f.3,
 * `discover.ts`). After a failed setup it waits per peer, 1 s doubled up to 5 min ±20 %,
 * and answers `backoff` without network traffic until then, unless there are new hints
 * (4f.4, VM8). Kept peers (4f.5, VM9, VM10) are set up at once, held with `node.conn.hold`
 * and set up again after a loss: after 1 s ±20 %, after `$goaway` at once, after a failure
 * when the waiting time is over.
 *
 * Same in Go (`connmgr.go`) and Rust (`connmgr.rs`).
 */
import { toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { backoffDelay, backoffError, BACKOFF_MIN_MS, withJitter } from "./dial-limits.ts";
import { openHold, type Hold } from "./hold.ts";
import { alligatorError, isAlligatorError } from "./errors.ts";
import type { PeerId } from "./identity.ts";
import { createPool, poolAdd, poolAll, poolConns, poolPeek, relayedConn, type Pool } from "./pool.ts";
import { GOAWAY, goawayRpc, goingAway, invokeName, isCallError, type RpcConn } from "./rpc.ts";

/** State of a peer as `onPeer` reports it (PLANUNG, states of the connection manager). */
export type PeerState = "idle" | "connecting" | "direct" | "relayed" | "backoff" | "closing";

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

export type Manager = {
	pool: Pool;
	/**
	 * Dials the hints and, with `search`, the addresses of all sources (VM4), and adds the
	 * connection (with `managerAdd`).
	 */
	dial: (peer: PeerId, hints: Uint8Array[], signal: AbortSignal, search: boolean) => Promise<RpcConn>;
	onPeer?: (peer: PeerId, state: PeerState) => void;
	/** last reported state per peer (hex); missing = idle */
	states: Map<string, PeerState>;
	/** connections to relays used for relaying, with the number of inner ones (VM6c) */
	outer: Map<RpcConn, { inner: number; own: boolean }>;
	/** waiting time per peer (hex) after a failed setup (VM8) */
	backoff: Map<string, Backoff>;
	/** clock and random of the waiting times (VM20) */
	now: () => number;
	random: () => number;
	/** `seq` of the peer's record in the address book, if any (a newer one lifts the waiting time) */
	seqOf: (peer: PeerId) => number | undefined;
	/** Search addresses (VM4); off with `"connect": false`: only the application's hints (VM19). */
	search: boolean;
	/** kept peers by peer ID (hex), in the order of `connect.keep` (VM9) */
	keep: Map<string, Kept>;
};

/**
 * A kept peer (VM9): its hints (from a ticket), the hold on its preferred connection (VM10)
 * and a pending new setup after a loss.
 */
export type Kept = { peer: PeerId; hints: Uint8Array[]; hold?: Hold; retry?: ReturnType<typeof setTimeout>; lost?: boolean };

/** Waiting time of a peer (VM8): failures in a row, until when, and what was known then. */
export type Backoff = { failures: number; until: number; hints: Set<string>; seq?: number; timer?: ReturnType<typeof setTimeout> };

export type ManagerOptions = { onPeer?: Manager["onPeer"]; now?: () => number; random?: () => number; seqOf?: Manager["seqOf"]; search?: boolean };

export function createManager(self: PeerId, dial: Manager["dial"], o: ManagerOptions = {}): Manager {
	const pool = createPool(self, () => Promise.reject(alligatorError("unreachable", "no address")));
	return {
		pool,
		dial,
		onPeer: o.onPeer,
		states: new Map(),
		outer: new Map(),
		backoff: new Map(),
		now: o.now ?? Date.now,
		random: o.random ?? Math.random,
		seqOf: o.seqOf ?? (() => undefined),
		search: o.search ?? true,
		keep: new Map(),
	};
}

/** The running waiting time of a peer, if any. */
function waiting(m: Manager, key: string): Backoff | undefined {
	const b = m.backoff.get(key);
	return b && m.now() < b.until ? b : undefined;
}

/** After a failed setup: wait twice as long as last time (VM8). */
function failed(m: Manager, peer: PeerId, hints: Uint8Array[]): void {
	const key = toHex(peer);
	const old = m.backoff.get(key);
	clearTimeout(old?.timer);
	const failures = (old?.failures ?? 0) + 1;
	const delay = backoffDelay(failures, m.random);
	const seq = m.seqOf(peer);
	const b: Backoff = { failures, until: m.now() + delay, hints: new Set([...(old?.hints ?? []), ...hints.map(toHex)]), ...(seq !== undefined ? { seq } : {}) };
	// report idle once the waiting time is over (without kept peers nothing else happens)
	b.timer = setTimeout(() => report(m, peer), delay + 1);
	b.timer.unref?.();
	m.backoff.set(key, b);
}

/** A connection to the peer came about: the next failure waits 1 s again (VM8). */
function succeeded(m: Manager, key: string): void {
	clearTimeout(m.backoff.get(key)?.timer);
	m.backoff.delete(key);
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
	if (best) return relayedConn(best) ? "relayed" : "direct";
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
	c.onGoingAway = () => queueMicrotask(() => report(m, peer));
	succeeded(m, toHex(peer));
	poolAdd(m.pool, c);
	report(m, peer);
	void c.done.then(() => report(m, peer));
}

/**
 * The preferred connection to `peer`: an open one at once, otherwise it waits for a setup
 * already running or collects addresses and dials once (VM3). Fails with `unreachable` when
 * no source knows an address.
 */
export async function managerConnect(m: Manager, peer: PeerId, o: ConnectOptions = {}): Promise<RpcConn> {
	return connectWith(m, peer, o, m.search);
}

/**
 * Keeps `peer` connected (VM9): sets it up now and holds it; after a loss again, without
 * anyone asking. `hints` are dialed first (addresses of a ticket).
 */
export function managerKeep(m: Manager, peer: PeerId, hints: Uint8Array[] = []): void {
	const key = toHex(peer);
	if (m.keep.has(key)) return;
	const k: Kept = { peer, hints };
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
	if (m.pool.closed || m.keep.get(toHex(k.peer)) !== k) return;
	const best = poolPeek(m.pool, k.peer);
	if (best) {
		if (k.hold?.conn !== best) {
			k.hold?.end();
			k.hold = openHold(best);
		}
		return;
	}
	if (k.hold) {
		// The held connection ended. Lost without $goaway, or closed as idle (a refused
		// hold): again after 1 s ±20 %. A limit of the other side counts as a failure with
		// a waiting time, else a peer that closes at once would be dialed without pause.
		// Other reasons (end, duplicate, direct): at once.
		const c = k.hold.conn;
		if (c.closed || goingAway(c)) {
			const reason = c.goawayRecv ?? c.goawaySent;
			if (reason === GOAWAY.limit) failed(m, k.peer, k.hints);
			else k.lost = reason === undefined || reason === GOAWAY.idle;
			k.hold.end();
			k.hold = undefined;
		}
	}
	const key = toHex(k.peer);
	if (m.pool.dialing.has(key) || k.retry || waiting(m, key)) return;
	if (k.lost) {
		k.lost = false;
		k.retry = setTimeout(() => {
			k.retry = undefined;
			keepTick(m, k);
		}, withJitter(BACKOFF_MIN_MS, m.random));
		k.retry.unref?.();
		return;
	}
	connectWith(m, k.peer, { addrs: k.hints }, m.search).catch(() => {
		// no waiting time from this failure (e.g. `limit`): try again in 1 s ±20 %
		if (!waiting(m, key)) k.lost = true;
		queueMicrotask(() => keepTick(m, k));
	});
}

async function connectWith(m: Manager, peer: PeerId, o: ConnectOptions, search: boolean): Promise<RpcConn> {
	if (m.pool.closed) throw alligatorError("closed", "the node is closed");
	const have = poolPeek(m.pool, peer);
	if (have) return have;
	const key = toHex(peer);
	let p = m.pool.dialing.get(key);
	if (!p) {
		const hints = o.addrs ?? [];
		const b = waiting(m, key);
		// during a waiting time: an error at once, without network traffic (VM3, VM8)
		if (b && !newHints(m, peer, b, hints)) throw backoffError(b.until - m.now());
		if (b) succeeded(m, key); // new hints: back to 1 s
		const signal = AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? CONNECT_TIMEOUT_MS), ...(o.signal ? [o.signal] : [])]);
		p = m.dial(peer, hints, signal, search).then(
			(c) => c,
			(e: unknown) => {
				// aborted by the caller: no failure of the peer
				if (!o.signal?.aborted && !m.pool.closed && !isAlligatorError(e, "limit")) failed(m, peer, hints);
				throw e;
			},
		).finally(() => {
			m.pool.dialing.delete(key);
			report(m, peer);
		});
		m.pool.dialing.set(key, p);
		report(m, peer);
	}
	const c = await p;
	return poolPeek(m.pool, peer) ?? c; // meanwhile another one may be preferred
}

/**
 * Calls `name` at `peer` over the preferred connection (VM16): once more over another one
 * if the handler surely did not run (`421`).
 */
export async function managerCall(m: Manager, peer: PeerId, name: string, args: Value[] = [], o: ConnectOptions = {}): Promise<Value> {
	for (let attempt = 0; ; attempt++) {
		const c = await managerConnect(m, peer, o);
		try {
			return await invokeName(c, name, args, o.signal);
		} catch (e) {
			if (attempt === 0 && isCallError(e, CODE.goingAway)) continue;
			throw e;
		}
	}
}

/**
 * A connection to a relay for dialing over it (VM6c): an open one of the node or a new one.
 * A new one closes gently when its last inner connection ends; an existing one stays.
 */
export async function managerRelay(m: Manager, base: Uint8Array, relay: PeerId, signal: AbortSignal): Promise<{ conn: RpcConn; release: () => void }> {
	const had = poolPeek(m.pool, relay);
	// the relay at its address, without searching (VM6c)
	const conn = await connectWith(m, relay, { addrs: [base], signal }, false);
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

/** Closes all connections gently: `$goaway` (0), at most 2 s for open calls (VM12). */
export async function managerClose(m: Manager): Promise<void> {
	m.pool.closed = true;
	for (const b of m.backoff.values()) clearTimeout(b.timer);
	for (const k of m.keep.values()) {
		clearTimeout(k.retry);
		k.hold?.end();
	}
	await Promise.all(poolAll(m.pool).map((c) => goawayRpc(c, GOAWAY.end, { maxWaitMs: CLOSE_NODE_WAIT_MS })));
}
