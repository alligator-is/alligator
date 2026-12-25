/**
 * Whether the own entry is still in the DHT (SPEC 2.4, PLANUNG KU1). Servers keep entries only in
 * memory and give them on to nobody: when those that took it are replaced or start again, nobody
 * finds the node until it publishes the next time. So the node asks one of them now and then, and
 * soon after a sign that something has happened to one.
 *
 * Used by the loop in `dht-run.ts`. Same behaviour as go/dht_kept.go and rust/src/dht_kept.rs.
 */
import { equalBytes } from "./bytes.ts";
import { openDhtEntry } from "./dht-entry.ts";
import { DHT_PUBLISH_MS } from "./dht-schedule.ts";
import { dhtAsk, type DhtService } from "./dht-service.ts";
import { type DhtNode, type DhtTable, dhtCommonBits } from "./dht-table.ts";
import type { PeerId } from "./identity.ts";

/** One of the servers with the entry is asked about this often. */
export const DHT_LOOK_MS = 300_000;
/** After a sign within this time: many nodes see the same one. */
export const DHT_SIGN_MS = 10_000;
/** After a sign at the earliest so long after the entry went out. */
export const DHT_SIGN_MIN_MS = 60_000;

/** The entry of one day as it went out. */
export type DhtPlaced = {
	day: number;
	target: Uint8Array;
	seq: number;
	/** When that was (clock). */
	at: number;
	/** The servers that took it. */
	takers: DhtNode[];
	/** Those of them that are contacts and have given no sign yet. */
	watched: DhtNode[];
};

/**
 * How much longer the node waits when the entry was gone `losses` times in a row: twice as long from
 * the second time on. Once is normal, all servers may be replaced one after the other; but servers
 * that throw the entry away must not make the node publish all the time.
 */
const longer = (losses: number): number => 2 ** Math.min(Math.max(losses - 1, 0), 10);

/** Waiting time until the next look, `random` in [0, 1): 4 to 6 min. */
export const dhtLookMs = (losses: number, random: number): number => Math.min(DHT_LOOK_MS * longer(losses), DHT_PUBLISH_MS) * (0.8 + 0.4 * random);

/** The same after a sign: when at the earliest (clock). */
export const dhtSignAt = (p: DhtPlaced, losses: number, clockMs: number, random: number): number => Math.max(clockMs + random * DHT_SIGN_MS, p.at + DHT_SIGN_MIN_MS * longer(losses));

/** Is the server a contact under this address that has answered the last request? */
function well(t: DhtTable, n: DhtNode): boolean {
	const c = t.buckets[dhtCommonBits(t.self, n.id)]?.contacts.find((x) => equalBytes(x.node.id, n.id));
	return c !== undefined && c.fails === 0 && !c.moved && c.node.port === n.port && equalBytes(c.node.ip, n.ip);
}

/** Notes who took the entry. */
export function dhtPlaced(s: DhtService, day: number, target: Uint8Array, seq: number, takers: DhtNode[]): DhtPlaced {
	return { day, target, seq, at: s.clock(), takers, watched: takers.filter((n) => well(s.table, n)) };
}

/** The same without a server that is to be forgotten (13.4); undefined if no other has the entry. */
export function dhtPlacedWithout(p: DhtPlaced, peer: PeerId): DhtPlaced | undefined {
	const others = (n: DhtNode) => !equalBytes(n.peerId, peer);
	const takers = p.takers.filter(others);
	return takers.length > 0 ? { ...p, takers, watched: p.watched.filter(others) } : undefined;
}

/** A sign: one of the servers has not answered, has another address or is no contact any more. Each counts once. */
export function dhtSign(p: DhtPlaced, t: DhtTable): boolean {
	const before = p.watched.length;
	p.watched = p.watched.filter((n) => well(t, n));
	return p.watched.length < before;
}

/**
 * Asks one of the servers for the entry; if it has it no longer or does not answer, all others.
 * False: fewer than half still have it. No answer proves nothing, but publishing once too often
 * does no harm.
 */
export async function dhtStillKept(s: DhtService, p: DhtPlaced, random: number): Promise<boolean> {
	const o = s.options;
	const has = async (n: DhtNode) => {
		const valid = (e: Parameters<typeof openDhtEntry>[0]) => !("error" in openDhtEntry(e, o.kNet, o.identity.peerId, p.day, s.now()));
		const a = await dhtAsk(s, n, { kind: "find_value", target: p.target }, (r) => !("entry" in r) || valid(r.entry)).catch(() => undefined);
		return a !== undefined && "entry" in a.reply && a.reply.entry.seq >= p.seq;
	};
	const first = Math.min(Math.floor(random * p.takers.length), p.takers.length - 1);
	if (await has(p.takers[first]!)) return true;
	const others = await Promise.all(p.takers.filter((_, i) => i !== first).map(has));
	return others.filter(Boolean).length * 2 >= p.takers.length;
}
