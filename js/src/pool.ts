/**
 * Connections per peer ID (Phase 2, step 2.6; SPEC 5.2 and 9.2).
 *
 * A pool holds all connections of a node, own and accepted ones. Per peer exactly
 * one is preferred: one that is more than 20 s newer (whoever dials again has lost the old one,
 * PLANUNG 4f.8), a direct one before one over a relay (PLANUNG VM6b), then the one
 * whose initiator has the bytewise smaller peer ID (SPEC 5.2). Both sides compute this the same way without coordinating.
 * Connections over the local transport (11.1) stand outside this rule: they are never drained
 * and preferred only when there is no other (PLANUNG 4f.3, finding of 4c.8). An accepted
 * connection competes only once the first message of its initiator has arrived: the initiator
 * may have dialed several at once and closes all but one without a word, so before that nobody
 * knows which one it keeps (PLANUNG 4f.8). So `poolAdd` sends an empty PAD (6.1) over an own
 * connection at once. A connection that only asks a question
 * (`FEATURE_PROBE`) never competes and never is preferred. New calls
 * go over the preferred one; every other one is drained (`drainRpc`) and closes as soon
 * as it has no open calls left. Concurrent `poolGet` to the same peer dial
 * only once.
 *
 *   const pool = createPool(selfId, (peer) => dialPeer(peer));
 *   serveNode(service, { …, onConn: (c) => poolAdd(pool, c) });
 *   const conn = await poolGet(pool, peerId);
 */
import { toHex } from "./bytes.ts";
import { FEATURE_PROBE } from "./hello.ts";
import type { PeerId } from "./identity.ts";
import { isMessageSocket } from "./message.ts";
import { isRelayed } from "./relay.ts";
import { sendFrame } from "./outbox.ts";
import { closeRpc, DEFAULT_DRAIN_GRACE_MS, drainRpc, GOAWAY, pingRpc, type RpcConn } from "./rpc.ts";
import { mayInitiate } from "./secure.ts";

/**
 * Connections of a node grouped by peer ID, with the dial function for missing ones and the
 * dials in progress.
 */
export type Pool = {
	self: PeerId;
	dial: (peer: PeerId) => Promise<RpcConn>;
	drainGraceMs: number;
	replaceAfterMs: number;
	/** Connections per peer (key: peer ID hex), in the order they were added */
	conns: Map<string, RpcConn[]>;
	/** dials in progress, so that concurrent requests dial only once */
	dialing: Map<string, Promise<RpcConn>>;
	closed: boolean;
};

/**
 * A connection newer than another one to the same peer by more than this replaces it, whatever
 * its path and initiator (5.2): two dialed at the same time differ by at most the deadline of a
 * setup (15 s), later nobody dials next to a connection that still works.
 */
export const REPLACE_AFTER_MS = 20_000;

/**
 * Options of a pool: `drainGraceMs`, how long a drained connection without open calls waits
 * before it closes (default `DEFAULT_DRAIN_GRACE_MS`); `replaceAfterMs` for tests (default
 * `REPLACE_AFTER_MS`).
 */
export type PoolOptions = { drainGraceMs?: number; replaceAfterMs?: number };

/**
 * Creates an empty pool for the node `self`; `dial` opens a connection to a peer when
 * `poolGet` finds none.
 */
export function createPool(self: PeerId, dial: (peer: PeerId) => Promise<RpcConn>, opts: PoolOptions = {}): Pool {
	return { self, dial, drainGraceMs: opts.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS, replaceAfterMs: opts.replaceAfterMs ?? REPLACE_AFTER_MS, conns: new Map(), dialing: new Map(), closed: false };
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

/** What a connection runs over (Appendix C, `peer-info`); this library never says `quic`. */
export type TransportName = "tcp" | "ws" | "quic" | "local" | "relay";

/** What an open connection runs over. */
export function transportOf(c: RpcConn): TransportName {
	if (isRelayed(c.sc.socket)) return "relay";
	if (localConn(c)) return "local";
	return isMessageSocket(c.sc.socket) ? "ws" : "tcp";
}

/** Did the other side dial this connection only to ask a question ({@link FEATURE_PROBE})? */
export function probeConn(c: RpcConn): boolean {
	return !c.sc.initiator && ((c.sc.remoteHello?.features ?? 0n) & FEATURE_PROBE) !== 0n;
}

/**
 * The preferred connection among the open ones that are not being drained: one that counts
 * already (own, or its initiator has sent) before a new accepted one, a network one before one
 * over the local transport, a much newer one (`REPLACE_AFTER_MS`), a direct one before one over
 * a relay (PLANUNG VM6b), then the one per SPEC 5.2; if there are several with the same initiator
 * (reconnect), the newest.
 */
function preferred(list: RpcConn[], pool: Pool): RpcConn | undefined {
	const all = list.filter((c) => !c.closed && !c.draining && !probeConn(c));
	const live = all.filter((c) => mayInitiate(c.sc));
	const open = live.length ? live : all;
	const net = open.filter((c) => !localConn(c));
	return preferredOf(net.length ? net : open, pool);
}

function preferredOf(list: RpcConn[], pool: Pool): RpcConn | undefined {
	let best: RpcConn | undefined;
	for (const c of list) {
		if (best && c.opened - best.opened > pool.replaceAfterMs) {
			best = c;
			continue;
		}
		if (best && relayedConn(c) !== relayedConn(best)) {
			if (!relayedConn(c)) best = c;
			continue;
		}
		if (!best || smallerInitiated(pool, c) || !smallerInitiated(pool, best)) best = c;
	}
	return best;
}

/**
 * Applies SPEC 5.2: everything except the preferred one is drained. Accepted connections
 * whose initiator has not sent yet stay out of it.
 */
function settle(pool: Pool, key: string): void {
	const list = (pool.conns.get(key) ?? []).filter((c) => !c.closed);
	if (list.length === 0) {
		pool.conns.delete(key);
		return;
	}
	pool.conns.set(key, list);
	// only network connections compete; local ones stay (finding of 4c.8)
	const net = list.filter((c) => !localConn(c) && !probeConn(c) && mayInitiate(c.sc));
	const best = preferredOf(net.filter((c) => !c.draining), pool);
	// over a relay against a direct one: reason 4 (VM11), otherwise 2
	if (!best) return;
	for (const c of net) {
		if (c === best || c.draining) continue;
		drainRpc(c, pool.drainGraceMs, relayedConn(c) && !relayedConn(best) ? GOAWAY.direct : GOAWAY.duplicate);
		endIfGone(c, pool.drainGraceMs);
	}
}

/** If nothing at all comes on a replaced connection within this time after a `$ping`, the other side is gone (5.2). */
export const GONE_TIMEOUT_MS = 5000;

/**
 * Closes a replaced connection (5.2) whose other side is gone without a word, such as a computer that is in
 * another network now. Otherwise calls that still run would keep it for up to a minute, and it takes one of
 * the few places of the peer (9.2, PLANUNG ND1).
 */
function endIfGone(c: RpcConn, graceMs = DEFAULT_DRAIN_GRACE_MS): void {
	const timer = setTimeout(() => void pingRpc(c, GONE_TIMEOUT_MS), graceMs);
	timer.unref?.();
	void c.done.then(() => clearTimeout(timer));
}

/** Adds a connection (own or accepted); required: the peer ID is known. */
export function poolAdd(pool: Pool, c: RpcConn): void {
	if (!c.peer) throw new Error("connection without peer ID");
	if (pool.closed) {
		closeRpc(c);
		return;
	}
	// the one in use: the other side may count it from now on, and send too (B7, PLANUNG VM21)
	if (c.sc.initiator) sendFrame(c, { type: "pad", bytes: new Uint8Array(0) });
	const key = toHex(c.peer);
	pool.conns.set(key, [...(pool.conns.get(key) ?? []), c]);
	settle(pool, key);
	if (!c.sc.initiator) void c.live.then(() => settle(pool, key)); // from now on it counts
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

/** All open connections to the peer, without those that only ask a question ({@link probeConn}). */
export function poolConns(pool: Pool, peer: PeerId): RpcConn[] {
	return (pool.conns.get(toHex(peer)) ?? []).filter((c) => !c.closed && !probeConn(c));
}

/** All open connections of the pool, also those that only ask a question. */
export function poolAll(pool: Pool): RpcConn[] {
	return [...pool.conns.values()].flat().filter((c) => !c.closed);
}

/** Closes all connections; later `poolAdd` close immediately. */
export function poolClose(pool: Pool): void {
	pool.closed = true;
	for (const list of pool.conns.values()) for (const c of list) closeRpc(c);
	pool.conns.clear();
}
