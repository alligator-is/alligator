/**
 * Connections per peer ID (Phase 2, step 2.6; SPEC 5.2 and 9.2).
 *
 * A pool holds all connections of a node, own and accepted ones. Per peer exactly
 * one is preferred: a direct one before one over a relay (PLANUNG VM6b), then the one
 * whose initiator has the bytewise smaller peer ID (SPEC 5.2). Both sides compute this the same way without coordinating.
 * Connections over the local transport (11.1) stand outside this rule: they are never drained
 * and preferred only when there is no other (PLANUNG 4f.3, finding of 4c.8). New calls
 * go over the preferred one; every other one is drained (`drainRpc`) and closes as soon
 * as it has no open calls left. Concurrent `poolGet` to the same peer dial
 * only once.
 *
 *   const pool = createPool(selfId, (peer) => dialPeer(peer));
 *   serveNode(service, { …, onConn: (c) => poolAdd(pool, c) });
 *   const conn = await poolGet(pool, peerId);
 */
import { toHex } from "./bytes.ts";
import type { PeerId } from "./identity.ts";
import { isRelayed } from "./relay.ts";
import { closeRpc, DEFAULT_DRAIN_GRACE_MS, drainRpc, GOAWAY, type RpcConn } from "./rpc.ts";

/**
 * Connections of a node grouped by peer ID, with the dial function for missing ones and the
 * dials in progress.
 */
export type Pool = {
	self: PeerId;
	dial: (peer: PeerId) => Promise<RpcConn>;
	drainGraceMs: number;
	/** Connections per peer (key: peer ID hex), in the order they were added */
	conns: Map<string, RpcConn[]>;
	/** dials in progress, so that concurrent requests dial only once */
	dialing: Map<string, Promise<RpcConn>>;
	closed: boolean;
};

/**
 * Options of a pool: `drainGraceMs`, how long a drained connection without open calls waits
 * before it closes (default `DEFAULT_DRAIN_GRACE_MS`).
 */
export type PoolOptions = { drainGraceMs?: number };

/**
 * Creates an empty pool for the node `self`; `dial` opens a connection to a peer when
 * `poolGet` finds none.
 */
export function createPool(self: PeerId, dial: (peer: PeerId) => Promise<RpcConn>, opts: PoolOptions = {}): Pool {
	return { self, dial, drainGraceMs: opts.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS, conns: new Map(), dialing: new Map(), closed: false };
}

/** Bytewise comparison (SPEC 5.2). */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}

/** Did the smaller peer ID dial this connection? */
function smallerInitiated(pool: Pool, c: RpcConn): boolean {
	const initiator = c.sc.initiator ? pool.self : c.peer!;
	const other = c.sc.initiator ? c.peer! : pool.self;
	return compareBytes(initiator, other) < 0;
}

/** Does the connection run over a relay? Both sides know it, without an IP address (VM6b). */
export function relayedConn(c: RpcConn): boolean {
	return isRelayed(c.sc.socket);
}

/**
 * Does the connection run over the local transport (named pipe, Unix socket; 11.1)? Such a
 * one is an admin channel of the same machine, e.g. of the app next to a network
 * connection of the same identity.
 */
export function localConn(c: RpcConn): boolean {
	return !isRelayed(c.sc.socket) && c.sc.socket.remoteAddress === undefined;
}

/**
 * The preferred connection among the open ones that are not being drained: a network one
 * before one over the local transport, a direct one before one over a relay (PLANUNG
 * VM6b), then the one per SPEC 5.2; if there are several with the same initiator
 * (reconnect), the newest.
 */
function preferred(list: RpcConn[], pool: Pool): RpcConn | undefined {
	const open = list.filter((c) => !c.closed && !c.draining);
	const net = open.filter((c) => !localConn(c));
	return preferredOf(net.length ? net : open, pool);
}

function preferredOf(list: RpcConn[], pool: Pool): RpcConn | undefined {
	let best: RpcConn | undefined;
	for (const c of list) {
		if (best && relayedConn(c) !== relayedConn(best)) {
			if (!relayedConn(c)) best = c;
			continue;
		}
		if (!best || smallerInitiated(pool, c) || !smallerInitiated(pool, best)) best = c;
	}
	return best;
}

/** Applies SPEC 5.2: everything except the preferred one is drained. */
function settle(pool: Pool, key: string): void {
	const list = (pool.conns.get(key) ?? []).filter((c) => !c.closed);
	if (list.length === 0) {
		pool.conns.delete(key);
		return;
	}
	pool.conns.set(key, list);
	// only network connections compete; local ones stay (finding of 4c.8)
	const net = list.filter((c) => !localConn(c));
	const best = preferredOf(net.filter((c) => !c.draining), pool);
	// over a relay against a direct one: reason 4 (VM11), otherwise 2
	if (best) for (const c of net) if (c !== best && !c.draining) drainRpc(c, pool.drainGraceMs, relayedConn(c) && !relayedConn(best) ? GOAWAY.direct : GOAWAY.duplicate);
}

/** Adds a connection (own or accepted); required: the peer ID is known. */
export function poolAdd(pool: Pool, c: RpcConn): void {
	if (!c.peer) throw new Error("connection without peer ID");
	if (pool.closed) {
		closeRpc(c);
		return;
	}
	const key = toHex(c.peer);
	pool.conns.set(key, [...(pool.conns.get(key) ?? []), c]);
	settle(pool, key);
	void c.done.then(() => settle(pool, key));
}

/** The preferred open connection to the peer, without dialing. */
export function poolPeek(pool: Pool, peer: PeerId): RpcConn | undefined {
	const list = pool.conns.get(toHex(peer));
	return list && preferred(list, pool);
}

/**
 * Connection to the peer: the preferred open one or a new one. Concurrent calls to the
 * same peer dial only once.
 */
export async function poolGet(pool: Pool, peer: PeerId): Promise<RpcConn> {
	if (pool.closed) throw new Error("pool closed");
	const have = poolPeek(pool, peer);
	if (have) return have;
	const key = toHex(peer);
	let p = pool.dialing.get(key);
	if (!p) {
		p = (async () => {
			try {
				poolAdd(pool, await pool.dial(peer));
			} finally {
				pool.dialing.delete(key);
			}
			const c = poolPeek(pool, peer);
			if (!c) throw new Error("no connection to the peer");
			return c;
		})();
		pool.dialing.set(key, p);
	}
	await p;
	return poolPeek(pool, peer) ?? p; // meanwhile an accepted one may be preferred
}

/** All open connections to the peer (for tests and tools). */
export function poolConns(pool: Pool, peer: PeerId): RpcConn[] {
	return (pool.conns.get(toHex(peer)) ?? []).filter((c) => !c.closed);
}

/** All open connections of the pool. */
export function poolAll(pool: Pool): RpcConn[] {
	return [...pool.conns.values()].flat().filter((c) => !c.closed);
}

/** Closes all connections; later `poolAdd` close immediately. */
export function poolClose(pool: Pool): void {
	pool.closed = true;
	for (const list of pool.conns.values()) for (const c of list) closeRpc(c);
	pool.conns.clear();
}
