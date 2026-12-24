/**
 * Routing table of the DHT (SPEC 2.2, PLANUNG DH11, DH12, DH16) as functions without network,
 * clock and randomness: they change the table and return whom the node should ask with
 * `ping` next. Sending, deadlines, limits per second and signatures belong to the caller.
 *
 * - One bucket per number of common prefix bits with the own ID, at most `DHT_BUCKET_SIZE`
 *   contacts and `DHT_REPLACEMENTS` replacements, both in the order of their last answer
 *   (oldest first). The order never depends on the clock.
 * - Old contacts stay: a newcomer to a full bucket waits as replacement until a contact
 *   leaves `DHT_MAX_FAILS` requests in a row unanswered.
 * - The length of the IDs is that of the own ID: 32 bytes in the own DHT, 20 in Mainline.
 *
 * Same in Go (`dht_table.go`) and Rust (`dht_table.rs`), checked with vectors/dht-table.json.
 */
import { equalBytes, toHex } from "./bytes.ts";
import { ipScope } from "./lookup.ts";

/** Contacts per bucket (k). */
export const DHT_BUCKET_SIZE = 20;
/** Replacements per bucket. */
export const DHT_REPLACEMENTS = 4;
/** A contact drops out after this many unanswered requests in a row. */
export const DHT_MAX_FAILS = 3;
/** Default of `perSubnet`: public contacts per /24 (IPv4) or /48 (IPv6) and bucket. */
export const DHT_PER_SUBNET = 2;

/** A node of the DHT under one address. */
export type DhtNode = {
	/** node ID, as long as the own one */
	id: Uint8Array;
	/** empty in Mainline */
	peerId: Uint8Array;
	/** 4 or 16 bytes; IPv4 in IPv6 (`::ffff:a.b.c.d`) counts as IPv4 */
	ip: Uint8Array;
	/** UDP port */
	port: number;
	/** null: none or not known */
	tcpPort: number | null;
};

/** A contact or replacement in the table. */
export type DhtTableContact = {
	node: DhtNode;
	/** time of the last answer (Unix time in ms); only information, no rule uses it */
	lastSeen: number;
	/** unanswered requests in a row */
	fails: number;
	/** another address that has answered too; it counts once `node` drops out */
	moved?: DhtNode;
};

/** Both lists in the order of the last answer, oldest first; replacements only while `contacts` is full. */
export type DhtBucket = { contacts: DhtTableContact[]; replacements: DhtTableContact[] };

export type DhtTableOptions = {
	/** public contacts per /24 or /48 and bucket, replacements included; 0 = no limit */
	perSubnet: number;
	/** take private addresses too (`"scope": "lan"`) */
	lan: boolean;
	/** take loopback addresses too (only if the node itself listens on nothing else) */
	loopback: boolean;
};

/** `buckets[i]` holds the nodes that share exactly i leading bits with `self`. */
export type DhtTable = DhtTableOptions & { self: Uint8Array; buckets: DhtBucket[] };

/** Creates an empty table for the own node ID; its length is the length of all IDs. */
export function createDhtTable(self: Uint8Array, options: DhtTableOptions): DhtTable {
	const buckets = Array.from({ length: self.length * 8 }, (): DhtBucket => ({ contacts: [], replacements: [] }));
	return { self: self.slice(), perSubnet: options.perSubnet, lan: options.lan, loopback: options.loopback, buckets };
}

/** Number of leading bits that two IDs share: the bucket of `b` in the table of `a`. */
export function dhtCommonBits(a: Uint8Array, b: Uint8Array): number {
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		const x = a[i]! ^ b[i]!;
		if (x !== 0) return i * 8 + Math.clz32(x) - 24;
	}
	return n * 8;
}

/**
 * Order by XOR distance to `target`: negative if `a` is closer than `b`, 0 if equal. All
 * three should have the same length; only what they have in common counts.
 */
export function dhtCompareDistance(target: Uint8Array, a: Uint8Array, b: Uint8Array): number {
	const n = Math.min(target.length, a.length, b.length);
	for (let i = 0; i < n; i++) {
		const d = (a[i]! ^ target[i]!) - (b[i]! ^ target[i]!);
		if (d !== 0) return d;
	}
	return 0;
}

/** IPv4 in IPv6 (`::ffff:a.b.c.d`) as its 4 bytes, everything else unchanged; always a copy. */
export function dhtCanonicalIp(ip: Uint8Array): Uint8Array {
	const mapped = ip.length === 16 && ip.subarray(0, 10).every((b) => b === 0) && ip[10] === 0xff && ip[11] === 0xff;
	return mapped ? ip.slice(12) : ip.slice();
}

const sameAddress = (a: DhtNode, b: DhtNode) => a.port === b.port && equalBytes(a.ip, b.ip);
const indexOfId = (list: DhtTableContact[], id: Uint8Array) => list.findIndex((c) => equalBytes(c.node.id, id));

/** A copy of the node with its canonical IP. */
const copyNode = (n: DhtNode): DhtNode => ({ id: n.id.slice(), peerId: n.peerId.slice(), ip: dhtCanonicalIp(n.ip), port: n.port, tcpPort: n.tcpPort });

/** A copy of the node if the table may hold it: another ID of the right length and an allowed address. */
export function dhtUsable(t: DhtTable, node: DhtNode): DhtNode | undefined {
	if (node.id.length !== t.self.length || equalBytes(node.id, t.self)) return undefined;
	if (node.port < 1 || node.port > 65_535 || (node.ip.length !== 4 && node.ip.length !== 16)) return undefined;
	const n = copyNode(node);
	const scope = ipScope(n.ip);
	return scope === "public" || (scope === "lan" && t.lan) || (scope === "loopback" && t.loopback) ? n : undefined;
}

/** The /24 (IPv4) or /48 (IPv6) of a public address, for `perSubnet`; undefined: not limited. */
export function dhtSubnet(ip: Uint8Array): string | undefined {
	return ipScope(ip) === "public" ? toHex(ip.subarray(0, ip.length === 4 ? 3 : 6)) : undefined;
}

/** Splits a list, nearest first: `rest` are those beyond `perSubnet` of one public subnet (0: nobody). */
export function dhtSpread<T>(list: T[], ip: (x: T) => Uint8Array, perSubnet: number): { first: T[]; rest: T[] } {
	const counts = new Map<string, number>();
	const out: { first: T[]; rest: T[] } = { first: [], rest: [] };
	for (const x of list) {
		const subnet = perSubnet > 0 ? dhtSubnet(ip(x)) : undefined;
		const n = subnet === undefined ? 0 : (counts.get(subnet) ?? 0);
		if (subnet !== undefined) counts.set(subnet, n + 1);
		(subnet === undefined || n < perSubnet ? out.first : out.rest).push(x);
	}
	return out;
}

/** Is the node in the table, not only as replacement, under this address? */
export function dhtIsContact(t: DhtTable, node: DhtNode): boolean {
	const b = t.buckets[dhtCommonBits(t.self, node.id)];
	const c = b?.contacts[indexOfId(b.contacts, node.id)];
	return c !== undefined && sameAddress(c.node, copyNode(node));
}

/**
 * Drops all contacts but those that `keep` names, whatever they have answered before. Who has answered
 * at another address, and replacements, take their place.
 */
export function dhtDropContacts(t: DhtTable, keep: (n: DhtNode) => boolean): void {
	for (const b of t.buckets)
		for (const c of b.contacts.filter((c) => !keep(c.node))) {
			c.fails = DHT_MAX_FAILS - 1;
			dhtFailed(t, c.node);
		}
}

/** Is there room for the address of `n` under `perSubnet`? The node's own ID does not count. */
function subnetHasRoom(t: DhtTable, b: DhtBucket, n: DhtNode): boolean {
	const subnet = dhtSubnet(n.ip);
	if (t.perSubnet === 0 || subnet === undefined) return true;
	const inSubnet = (c: DhtTableContact) => dhtSubnet(c.node.ip) === subnet && !equalBytes(c.node.id, n.id);
	return b.contacts.filter(inSubnet).length + b.replacements.filter(inSubnet).length < t.perSubnet;
}

/** The answer of `n` counts for `c` too; a TCP port that is not known keeps the old one. */
function answered(c: DhtTableContact, n: DhtNode, nowMs: number): DhtTableContact {
	return { node: { ...n, tcpPort: n.tcpPort ?? c.node.tcpPort }, lastSeen: nowMs, fails: 0 };
}

/**
 * Someone names a node as server: in a request of its own or in an answer. That is only a
 * hint, the table stays as it is. Returns the node if it is worth a `ping`.
 */
export function dhtCandidate(t: DhtTable, node: DhtNode): DhtNode | undefined {
	const n = dhtUsable(t, node);
	if (!n) return undefined;
	const b = t.buckets[dhtCommonBits(t.self, n.id)]!;
	const known = b.contacts[indexOfId(b.contacts, n.id)] ?? b.replacements[indexOfId(b.replacements, n.id)];
	if (known) {
		if (sameAddress(known.node, n) || (known.moved && sameAddress(known.moved, n))) return undefined;
	} else if (b.contacts.length >= DHT_BUCKET_SIZE && b.replacements.length >= DHT_REPLACEMENTS) return undefined;
	return subnetHasRoom(t, b, n) ? n : undefined;
}

/**
 * A server has answered an own request (`ping`, `find_node`, `find_value`) with a valid
 * signature; `node` holds the address that was asked. Returns the contact to `ping`: the
 * one longest without an answer if the bucket is full, or the known address of a node that
 * answers from another one.
 */
export function dhtAnswered(t: DhtTable, node: DhtNode, nowMs: number): DhtNode | undefined {
	const n = dhtUsable(t, node);
	if (!n) return undefined;
	const b = t.buckets[dhtCommonBits(t.self, n.id)]!;
	const i = indexOfId(b.contacts, n.id);
	if (i >= 0) {
		const c = b.contacts[i]!;
		if (sameAddress(c.node, n)) {
			b.contacts.splice(i, 1);
			b.contacts.push(answered(c, n, nowMs));
			return undefined;
		}
		if (!subnetHasRoom(t, b, n)) return undefined;
		c.moved = n;
		return c.node;
	}
	if (!subnetHasRoom(t, b, n)) return undefined;
	const j = indexOfId(b.replacements, n.id);
	if (j >= 0) {
		const [r] = b.replacements.splice(j, 1);
		b.replacements.push(answered(r!, n, nowMs));
		return undefined;
	}
	const added: DhtTableContact = { node: n, lastSeen: nowMs, fails: 0 };
	if (b.contacts.length < DHT_BUCKET_SIZE) {
		b.contacts.push(added);
		return undefined;
	}
	if (b.replacements.length >= DHT_REPLACEMENTS) return undefined;
	b.replacements.push(added);
	return b.contacts[0]!.node;
}

/** Puts `c` or else the latest replacement first in the bucket; returns it for a `ping`. */
function moveUp(t: DhtTable, b: DhtBucket, moved?: DhtTableContact): DhtNode | undefined {
	const next = moved && subnetHasRoom(t, b, moved.node) ? moved : b.replacements.pop();
	if (!next) return undefined;
	b.contacts.unshift(next);
	return next.node;
}

/**
 * A node has not answered an own request in time; `node` holds the address that was asked.
 * Returns the contact to `ping`: the same one again while another waits for its place, or
 * the one that has just moved up.
 */
export function dhtFailed(t: DhtTable, node: DhtNode): DhtNode | undefined {
	const n = copyNode(node);
	const b = t.buckets[dhtCommonBits(t.self, n.id)];
	if (!b) return undefined;
	const j = indexOfId(b.replacements, n.id);
	if (j >= 0 && sameAddress(b.replacements[j]!.node, n)) b.replacements.splice(j, 1);
	const i = indexOfId(b.contacts, n.id);
	const c = b.contacts[i];
	if (!c || !sameAddress(c.node, n)) return undefined;
	c.fails++;
	if (c.fails < DHT_MAX_FAILS) return c.moved || b.replacements.length > 0 ? c.node : undefined;
	b.contacts.splice(i, 1);
	return moveUp(t, b, c.moved && { node: c.moved, lastSeen: c.lastSeen, fails: 0 });
}

/** Removes a node from the table (14.4). Returns the replacement that moved up, for a `ping`. */
export function dhtRemove(t: DhtTable, id: Uint8Array): DhtNode | undefined {
	const b = t.buckets[dhtCommonBits(t.self, id)];
	if (!b) return undefined;
	const j = indexOfId(b.replacements, id);
	if (j >= 0) b.replacements.splice(j, 1);
	const i = indexOfId(b.contacts, id);
	if (i < 0) return undefined;
	b.contacts.splice(i, 1);
	return moveUp(t, b);
}

const contactsByDistance = (t: DhtTable, target: Uint8Array) => t.buckets.flatMap((b) => b.contacts.map((c) => c.node)).sort((a, b) => dhtCompareDistance(target, a.id, b.id));

/**
 * The up to `n` contacts closest to `target`, closest first, but those beyond `perSubnet` of one
 * public subnet only after all others: `perSubnet` holds per bucket, and near the own ID one subnet
 * could fill many of them.
 */
export function dhtNearest(t: DhtTable, target: Uint8Array, n: number): DhtNode[] {
	const { first, rest } = dhtSpread(contactsByDistance(t, target), (x) => x.ip, t.perSubnet);
	return [...first, ...rest].slice(0, n);
}

/** How many contacts are closer to `target` than the node itself, of one public subnet at most `perSubnet` (for `far`, dht-store.ts). */
export function dhtCloserCount(t: DhtTable, target: Uint8Array): number {
	const closer = contactsByDistance(t, target).filter((x) => dhtCompareDistance(target, x.id, t.self) < 0);
	return dhtSpread(closer, (x) => x.ip, t.perSubnet).first.length;
}
