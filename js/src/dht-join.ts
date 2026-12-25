/**
 * `node.dht.join` (SPEC 2.3, PLANUNG DH14): two nodes with `"verify"` show each other over a direct
 * connection that they hold a token with the right to it. Same behaviour as go/dht_join.go and
 * rust/src/dht_join.rs.
 *
 * - The callee looks at the tokens of the caller, then calls `node.dht.join` on the same connection
 *   itself, and answers `null` after that. So one call verifies both sides.
 * - Whoever has a call of its own open on this connection answers without calling back: there is no
 *   loop, and two that check each other at the same time do not wait for each other.
 */
import { tokenGrant, peerTokenCount, type Authorizer } from "./authorizer.ts";
import { CODE } from "./callstate.ts";
import { DHT_IDS } from "./dht-node.ts";
import type { DhtService } from "./dht-service.ts";
import type { DhtNode } from "./dht-table.ts";
import { dhtGrant } from "./dht-verify.ts";
import type { PeerId } from "./identity.ts";
import { tcpRemote } from "./nat.ts";
import { callError, invokeName, type RpcConn, type ServiceMethod } from "./rpc.ts";

export const DHT_JOIN = "node.dht.join";
/** Deadline of the call back; the caller waits longer (`DHT_CHECK_MS`). */
export const DHT_JOIN_MS = 5_000;
/** A connection opened only for a check closes after this long without use. */
export const DHT_CHECK_IDLE_MS = 10_000;
/**
 * So far ahead the end of a token is looked for (s): longer than a contact stays verified
 * (`DHT_VERIFIED_MS`), so that the end of the day is told from the end of the token.
 */
export const DHT_JOIN_AHEAD_S = 90_000;

export const DHT_JOIN_DESCRIBE = {
	desc: "shows the right to take part in the DHT; the callee calls back on the same connection",
	args: { t: "tuple", elems: [] },
	result: { t: "null" },
};

/** What `node.dht.join` needs from the node. */
export type DhtJoinOptions = {
	authorizer: Authorizer;
	/** The DHT, around a switch of the network key one service per key (2.6); empty until it has started. */
	services: () => DhtService[];
	/** The preferred open connection to a peer. */
	peek: (peer: PeerId) => RpcConn | undefined;
	/** Opens a connection to the TCP port of a contact, only for the check. */
	dial: (node: DhtNode, signal: AbortSignal) => Promise<RpcConn>;
};

/** `calls`: own open calls of `node.dht.join` per connection. */
export type DhtJoin = DhtJoinOptions & { calls: Map<RpcConn, number> };

export const createDhtJoin = (o: DhtJoinOptions): DhtJoin => ({ ...o, calls: new Map() });

async function callJoin(j: DhtJoin, c: RpcConn, signal: AbortSignal): Promise<void> {
	j.calls.set(c, (j.calls.get(c) ?? 0) + 1);
	try {
		await invokeName(c, DHT_JOIN, [], signal);
	} finally {
		const n = j.calls.get(c)! - 1;
		if (n > 0) j.calls.set(c, n);
		else j.calls.delete(c);
	}
}

/** `join` of `DhtVerifyOptions`: calls at a contact, over the open direct connection or a new one. */
export async function dhtJoin(j: DhtJoin, node: DhtNode, signal: AbortSignal): Promise<boolean> {
	const open = j.peek(node.peerId);
	const c = open && tcpRemote(open) ? open : await j.dial(node, signal);
	// who presents no token has no right to show
	if (!c.sc.remoteHello?.tokenRefs?.length && peerTokenCount(j.authorizer, node.peerId) === 0) return false;
	const leaving = () => c.draining || c.closed;
	try {
		await callJoin(j, c, signal);
	} catch (e) {
		if (signal.aborted || !leaving()) throw e;
	}
	return leaving();
}

/** The method for peers with the right to it (8.5); not over the local transport or a relay. */
export function dhtJoinMethod(j: DhtJoin, id: number = DHT_IDS.join): ServiceMethod {
	return {
		name: DHT_JOIN,
		id,
		describe: DHT_JOIN_DESCRIBE,
		handler: async (call, signal) => {
			if (call.args.length !== 0) throw callError(CODE.badRequest, "no arguments");
			const { conn, peer } = call;
			if (!peer || !tcpRemote(conn)) throw callError(CODE.forbidden, "only over a direct connection");
			const services = j.services();
			const first = services[0];
			if (!first) throw callError(CODE.unreachable, "the DHT is not running yet");
			const now = () => new Date(first.now());
			// the decision for the call may be up to a minute old
			const grant = tokenGrant(j.authorizer, peer, DHT_JOIN, now(), DHT_JOIN_AHEAD_S);
			if (!grant) throw callError(CODE.forbidden);
			for (const s of services) dhtGrant(s, peer, { until: grant.until, holds: () => grant.holds(now()) });
			// what comes back does not change the answer: the other side hears of it by our call
			if (!j.calls.has(conn)) await callJoin(j, conn, AbortSignal.any([signal, AbortSignal.timeout(DHT_JOIN_MS)])).catch(() => {});
			return null;
		},
	};
}
