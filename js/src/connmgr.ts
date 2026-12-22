/**
 * Connection manager of a running node (SPEC 13.1, PLANUNG VM1–VM3, VM6, VM16, VM21; step
 * 4f.2): all connections of the node go into one pool (5.2, a direct one before one over a
 * relay); `nodeConnect` returns the preferred connection to a peer or dials it once, also
 * when several ask at the same time; `nodeCall` calls over it and tries once more on `421`.
 * Over a relay it reuses an open connection to the relay (VM6c). Without an open connection
 * it collects addresses from all sources and dials them in the race with supply (4f.3,
 * `discover.ts`). Waiting times (4f.4) and kept peers (4f.5) follow in later steps.
 *
 * Same in Go (`connmgr.go`) and Rust (`connmgr.rs`).
 */
import { toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import type { PeerId } from "./identity.ts";
import { createPool, poolAdd, poolAll, poolConns, poolPeek, relayedConn, type Pool } from "./pool.ts";
import { GOAWAY, goawayRpc, invokeName, isCallError, type RpcConn } from "./rpc.ts";

/** State of a peer as `onPeer` reports it (PLANUNG, states of the connection manager). */
export type PeerState = "idle" | "connecting" | "direct" | "relayed" | "closing";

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
};

export function createManager(self: PeerId, dial: Manager["dial"], onPeer?: Manager["onPeer"]): Manager {
	const pool = createPool(self, () => Promise.reject(alligatorError("unreachable", "no address")));
	return { pool, dial, onPeer, states: new Map(), outer: new Map() };
}

/** The state of a peer from the pool. */
export function peerState(m: Manager, peer: PeerId): PeerState {
	const best = poolPeek(m.pool, peer);
	if (best) return relayedConn(best) ? "relayed" : "direct";
	if (m.pool.dialing.has(toHex(peer))) return "connecting";
	return poolConns(m.pool, peer).length ? "closing" : "idle";
}

/** Reports a changed state to `onPeer`. */
function report(m: Manager, peer: PeerId): void {
	const key = toHex(peer);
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
	return connectWith(m, peer, o, true);
}

async function connectWith(m: Manager, peer: PeerId, o: ConnectOptions, search: boolean): Promise<RpcConn> {
	if (m.pool.closed) throw alligatorError("closed", "the node is closed");
	const have = poolPeek(m.pool, peer);
	if (have) return have;
	const key = toHex(peer);
	let p = m.pool.dialing.get(key);
	if (!p) {
		const signal = AbortSignal.any([AbortSignal.timeout(o.timeoutMs ?? CONNECT_TIMEOUT_MS), ...(o.signal ? [o.signal] : [])]);
		p = m.dial(peer, o.addrs ?? [], signal, search).finally(() => {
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
	await Promise.all(poolAll(m.pool).map((c) => goawayRpc(c, GOAWAY.end, { maxWaitMs: CLOSE_NODE_WAIT_MS })));
}
