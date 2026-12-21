/**
 * Verbindungen pro Peer-ID (Phase 2, Schritt 2.6; SPEC 5.2 und 9.2).
 *
 * Ein Pool hält alle Verbindungen eines Knotens, eigene und angenommene. Pro Peer gilt
 * genau eine als bevorzugt: die, deren Initiator die bytewise kleinere Peer-ID hat
 * (SPEC 5.2). Beide Seiten rechnen das gleich aus, ohne sich abzusprechen. Neue Aufrufe
 * gehen über die bevorzugte; jede andere wird abgebaut (`drainRpc`) und schließt, sobald
 * sie keine offenen Aufrufe mehr hat. Gleichzeitige `poolGet` zum selben Peer wählen
 * nur einmal.
 *
 *   const pool = createPool(selfId, (peer) => dialPeer(peer));
 *   serveNode(service, { …, onConn: (c) => poolAdd(pool, c) });
 *   const conn = await poolGet(pool, peerId);
 */
import { toHex } from "./bytes.ts";
import type { PeerId } from "./identity.ts";
import { closeRpc, DEFAULT_DRAIN_GRACE_MS, drainRpc, type RpcConn } from "./rpc.ts";

export type Pool = {
	self: PeerId;
	dial: (peer: PeerId) => Promise<RpcConn>;
	drainGraceMs: number;
	/** Verbindungen pro Peer (Schlüssel: Peer-ID hex), in der Reihenfolge der Aufnahme */
	conns: Map<string, RpcConn[]>;
	/** laufende Verbindungsaufbauten, damit gleichzeitige Anfragen nur einmal wählen */
	dialing: Map<string, Promise<RpcConn>>;
	closed: boolean;
};

export type PoolOptions = { drainGraceMs?: number };

export function createPool(self: PeerId, dial: (peer: PeerId) => Promise<RpcConn>, opts: PoolOptions = {}): Pool {
	return { self, dial, drainGraceMs: opts.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS, conns: new Map(), dialing: new Map(), closed: false };
}

/** Bytewise Vergleich (SPEC 5.2). */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}

/** Hat bei dieser Verbindung die kleinere Peer-ID gewählt? */
function smallerInitiated(pool: Pool, c: RpcConn): boolean {
	const initiator = c.sc.initiator ? pool.self : c.peer!;
	const other = c.sc.initiator ? c.peer! : pool.self;
	return compareBytes(initiator, other) < 0;
}

/**
 * Die bevorzugte Verbindung unter den offenen, die nicht abgebaut werden: die nach
 * SPEC 5.2; gibt es mehrere mit demselben Initiator (Neuaufbau), die jüngste.
 */
function preferred(list: RpcConn[], pool: Pool): RpcConn | undefined {
	let best: RpcConn | undefined;
	for (const c of list) {
		if (c.closed || c.draining) continue;
		if (!best || smallerInitiated(pool, c) || !smallerInitiated(pool, best)) best = c;
	}
	return best;
}

/** Wendet SPEC 5.2 an: alles außer der bevorzugten wird abgebaut. */
function settle(pool: Pool, key: string): void {
	const list = (pool.conns.get(key) ?? []).filter((c) => !c.closed);
	if (list.length === 0) {
		pool.conns.delete(key);
		return;
	}
	pool.conns.set(key, list);
	const best = preferred(list, pool);
	if (best) for (const c of list) if (c !== best) drainRpc(c, pool.drainGraceMs);
}

/** Nimmt eine Verbindung auf (eigene oder angenommene); Pflicht: Peer-ID ist bekannt. */
export function poolAdd(pool: Pool, c: RpcConn): void {
	if (!c.peer) throw new Error("Verbindung ohne Peer-ID");
	if (pool.closed) {
		closeRpc(c);
		return;
	}
	const key = toHex(c.peer);
	pool.conns.set(key, [...(pool.conns.get(key) ?? []), c]);
	settle(pool, key);
	void c.done.then(() => settle(pool, key));
}

/** Die bevorzugte offene Verbindung zum Peer, ohne zu wählen. */
export function poolPeek(pool: Pool, peer: PeerId): RpcConn | undefined {
	const list = pool.conns.get(toHex(peer));
	return list && preferred(list, pool);
}

/**
 * Verbindung zum Peer: die bevorzugte offene oder eine neue. Gleichzeitige Aufrufe zum
 * selben Peer wählen nur einmal.
 */
export async function poolGet(pool: Pool, peer: PeerId): Promise<RpcConn> {
	if (pool.closed) throw new Error("Pool geschlossen");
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
			if (!c) throw new Error("keine Verbindung zum Peer");
			return c;
		})();
		pool.dialing.set(key, p);
	}
	await p;
	return poolPeek(pool, peer) ?? p; // inzwischen evtl. eine angenommene bevorzugt
}

/** Alle offenen Verbindungen zum Peer (für Tests und Werkzeuge). */
export function poolConns(pool: Pool, peer: PeerId): RpcConn[] {
	return (pool.conns.get(toHex(peer)) ?? []).filter((c) => !c.closed);
}

/** Schließt alle Verbindungen; spätere `poolAdd` schließen sofort. */
export function poolClose(pool: Pool): void {
	pool.closed = true;
	for (const list of pool.conns.values()) for (const c of list) closeRpc(c);
	pool.conns.clear();
}
