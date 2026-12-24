/**
 * `"verify": true` of the own DHT (SPEC 2.3, PLANUNG DH14): the node takes only contacts that have
 * shown with `node.dht.join`, over a direct connection, that they hold a token with this right.
 * Here: who is verified and until when, and the running checks. In what order they run is in
 * `dht-check.ts`, the call itself in `dht-node.ts`. Same behaviour as go/dht_verify.go and
 * rust/src/dht_verify.rs.
 *
 * - Verified is a peer ID, not an address: whoever names itself at an address has signed there.
 * - A contact is checked after its answer to `ping`, which gives its TCP port: so a connection
 *   goes only to an IP that has answered the node itself.
 * - It ends with the token, after `DHT_VERIFIED_MS` at the latest, and at once with a revocation.
 */
import { fromHex, toHex } from "./bytes.ts";
import { createDhtChecks, dhtCheckDone, dhtCheckForget, dhtCheckNext, dhtCheckPaused, dhtCheckSweep, dhtCheckWant, dhtRenewDue, type DhtChecks } from "./dht-check.ts";
import { dhtNodeId } from "./dht-entry.ts";
import { dhtNodeAt, dhtPing, ipText, type DhtService } from "./dht-service.ts";
import { dhtAnswered, dhtRemove, dhtUsable, type DhtNode } from "./dht-table.ts";
import type { PeerId } from "./identity.ts";
import { ipKey } from "./limits.ts";

/** A contact is verified at most this long, then it is checked again. */
export const DHT_VERIFIED_MS = 86_400_000;
/** Deadline of one check: connection, handshake and `node.dht.join`. */
export const DHT_CHECK_MS = 10_000;
/** The other side has answered without calling back: its own call may still be on its way. */
export const DHT_CHECK_GRACE_MS = 1_000;

/** The right of a peer: until when (Unix time in ms), and whether it still holds after a change of the rules. */
export type DhtGrant = { until: number; holds: () => boolean };

export type DhtVerifyOptions = {
	/**
	 * Calls `node.dht.join` at a contact, IP and TCP port from its answer. The other side calls back
	 * on the same connection, and `dhtGrant` hears of it. Resolves with true if the connection was
	 * replaced by another one meanwhile (5.2), so that another try makes sense; fails if there was
	 * no answer.
	 */
	join: (node: DhtNode, signal: AbortSignal) => Promise<boolean>;
	/** Counts the changes of the rules (`Authorizer.version`). */
	version: () => number;
};

/** A verified peer; `at`: since when (`clock`); `n` tells two grants apart. */
type Verified = DhtGrant & { peerId: PeerId; at: number; n: number };
/** A wanted check and those who wait for it. */
type Check = { node: DhtNode; waiters: ((ok: boolean) => void)[] };

export type DhtVerify = {
	options: DhtVerifyOptions;
	peers: Map<string, Verified>;
	/** Changes of the rules when all of them were looked at last. */
	version: number;
	grants: number;
	checks: DhtChecks;
	open: Map<string, Check>;
	/** Peers that no longer have the right; `dht.cache` drops them too. */
	ended: Set<string>;
	stop: AbortController;
};

export const createDhtVerify = (options: DhtVerifyOptions): DhtVerify => ({
	options,
	peers: new Map(),
	version: options.version(),
	grants: 0,
	checks: createDhtChecks(),
	open: new Map(),
	ended: new Set(),
	stop: new AbortController(),
});

const checkKey = (n: DhtNode) => `${toHex(n.peerId)} ${toHex(n.ip)} ${n.port}`;

function checkNode(s: DhtService, key: string): DhtNode {
	const [peer, ip, port] = key.split(" ");
	return dhtNodeAt(s, fromHex(peer!), fromHex(ip!), Number(port), null);
}

/** Takes out everyone whose time is over or whose right has ended. */
export function dhtPrune(s: DhtService): void {
	const v = s.verify;
	if (!v) return;
	const version = v.options.version();
	const changed = version !== v.version;
	v.version = version;
	for (const [key, p] of v.peers) {
		const ended = s.now() >= p.until || (changed && !p.holds());
		if (!ended && s.clock() - p.at < DHT_VERIFIED_MS) continue;
		v.peers.delete(key);
		if (ended) v.ended.add(key); // after a day it may still be in dht.cache: it is asked again
		dhtPing(s, dhtRemove(s.table, dhtNodeId(s.options.kNet, p.peerId)));
	}
}

/** May this peer be a contact now? Without `"verify"` everyone. */
export function dhtVerified(s: DhtService, peerId: PeerId): boolean {
	if (!s.verify) return true;
	dhtPrune(s);
	return s.verify.peers.has(toHex(peerId));
}

/** Verified contacts in the table; null without `"verify"`. */
export function dhtVerifiedCount(s: DhtService): number | null {
	if (!s.verify) return null;
	dhtPrune(s);
	return s.table.buckets.reduce((n, b) => n + b.contacts.filter((c) => s.verify!.peers.has(toHex(c.node.peerId))).length, 0);
}

/** A verified contact has answered: it comes into the table, and hears of this node if that is a server. */
function takeIn(s: DhtService, node: DhtNode): void {
	dhtPing(s, dhtAnswered(s.table, node, s.now()));
	if (s.options.server()) dhtPing(s, node);
}

/** The peer has called `node.dht.join` here and may do so. */
export function dhtGrant(s: DhtService, peerId: PeerId, grant: DhtGrant): void {
	const v = s.verify;
	if (!v || s.closed) return;
	const peer = toHex(peerId);
	v.peers.set(peer, { ...grant, peerId, at: s.clock(), n: ++v.grants });
	v.ended.delete(peer);
	// whoever waits for this peer has the answer; a check that has not begun is not needed any more
	for (const [key, c] of v.open) {
		if (toHex(c.node.peerId) !== peer) continue;
		if (!v.checks.running.some((e) => e.key === key)) v.open.delete(key);
		dhtCheckForget(v.checks, key);
		takeIn(s, c.node);
		for (const done of c.waiters.splice(0)) done(true);
	}
	// where a check has failed before, it is asked again now
	for (const key of [...v.checks.failed.keys()].filter((k) => k.startsWith(`${peer} `))) {
		dhtCheckForget(v.checks, key);
		dhtPing(s, checkNode(s, key));
	}
}

const failedOf = (v: DhtVerify, peerId: PeerId) => [...v.checks.failed.keys()].filter((k) => k.startsWith(`${toHex(peerId)} `));

/** What is kept of the checks of a peer (14.4): until when it is verified (Unix time in ms), and where a check has failed. */
export function dhtVerifyKnown(s: DhtService, peerId: PeerId): { until: number | null; failed: DhtNode[] } | undefined {
	const v = s.verify;
	if (!v) return undefined;
	dhtPrune(s);
	const p = v.peers.get(toHex(peerId));
	const failed = failedOf(v, peerId).map((k) => checkNode(s, k));
	if (!p && !failed.length) return undefined;
	return { until: p ? Math.min(p.until, s.now() + DHT_VERIFIED_MS - (s.clock() - p.at)) : null, failed };
}

/** Forgets that a peer is verified, with its tokens, and its failed checks (14.4). True if there was any of it. */
export function dhtVerifyForget(s: DhtService, peerId: PeerId): boolean {
	const v = s.verify;
	if (!v) return false;
	const failed = failedOf(v, peerId);
	for (const key of failed) v.checks.failed.delete(key);
	return v.peers.delete(toHex(peerId)) || failed.length > 0;
}

/** Does this contact pause after a failed check? Then it gets no `ping` either. */
export const dhtPaused = (s: DhtService, node: DhtNode): boolean => s.verify !== undefined && !dhtVerified(s, node.peerId) && dhtCheckPaused(s.verify.checks, checkKey(node), s.clock());

/**
 * Checks a contact that has answered `ping`. True: it is verified, at once if it was before (but
 * `renew` checks it again). `urgent`: a search or the start waits for the result.
 */
export function dhtCheck(s: DhtService, contact: DhtNode, o: { urgent: boolean; renew?: boolean }): Promise<boolean> {
	const v = s.verify;
	if (!v || (dhtVerified(s, contact.peerId) && !o.renew)) return Promise.resolve(true);
	const node = dhtUsable(s.table, contact);
	if (!node || node.tcpPort === null || s.closed) return Promise.resolve(false);
	const key = checkKey(node);
	const r = dhtCheckWant(v.checks, key, ipKey(ipText(node.ip)), o.urgent, s.clock());
	if (r.dropped) end(v, r.dropped, false);
	if (!r.wanted) return Promise.resolve(false);
	const c = v.open.get(key) ?? { node, waiters: [] };
	v.open.set(key, c);
	const done = new Promise<boolean>((resolve) => c.waiters.push(resolve));
	next(s, v);
	return done;
}

function end(v: DhtVerify, key: string, ok: boolean): void {
	const c = v.open.get(key);
	v.open.delete(key);
	for (const done of c?.waiters ?? []) done(ok);
}

function next(s: DhtService, v: DhtVerify): void {
	for (const key of dhtCheckNext(v.checks, s.clock())) void run(s, v, key, v.open.get(key)!);
}

/** Waits until `dhtGrant` says that the contact is verified, but not long. */
function grace(c: Check, stop: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			stop.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, DHT_CHECK_GRACE_MS);
		stop.addEventListener("abort", done);
		c.waiters.push(done);
	});
}

async function run(s: DhtService, v: DhtVerify, key: string, c: Check): Promise<void> {
	const peer = toHex(c.node.peerId);
	const before = v.peers.get(peer)?.n;
	const granted = () => (v.peers.get(peer)?.n ?? before) !== before;
	const signal = AbortSignal.any([AbortSignal.timeout(DHT_CHECK_MS), v.stop.signal]);
	try {
		let again = await v.options.join(c.node, signal);
		if (again && !granted()) again = await v.options.join(c.node, signal);
		if (!granted()) await grace(c, v.stop.signal);
		// it has answered but not shown the right: not even a start contact any more
		if (!granted() && !v.peers.has(peer) && !again) v.ended.add(peer);
	} catch {
		// not reached, or this node has no right there: perhaps later
	}
	dhtCheckDone(v.checks, key, granted(), s.clock());
	end(v, key, granted());
	if (!s.closed) next(s, v);
}

/**
 * From the loop: checks one contact again whose time is running out (one at a time), and forgets
 * sources whose failed checks count no more.
 */
export function dhtRenew(s: DhtService): void {
	const v = s.verify;
	if (!v) return;
	dhtPrune(s);
	dhtCheckSweep(v.checks, s.clock());
	for (const b of s.table.buckets) {
		for (const { node } of b.contacts) {
			const p = v.peers.get(toHex(node.peerId));
			if (!p || node.tcpPort === null || dhtCheckPaused(v.checks, checkKey(node), s.clock())) continue;
			// until its token ends or the day is over, whichever comes first
			const passed = s.clock() - p.at;
			const length = Math.min(p.until - s.now() + passed, DHT_VERIFIED_MS);
			if (dhtRenewDue(0, length, passed)) return void dhtCheck(s, node, { urgent: true, renew: true });
		}
	}
}

/** Ends all checks; the service is closed. */
export function closeDhtVerify(v: DhtVerify): void {
	v.stop.abort();
	for (const key of [...v.open.keys()]) end(v, key, false);
}
