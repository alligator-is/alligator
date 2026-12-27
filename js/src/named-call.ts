/**
 * Calls by the name of a service (SPEC 11.4, 12.1, PLANUNG SA5): a name under `peers` in node.json
 * stands for one node or for several instances of a service. `namedCall` calls the one, or spreads the
 * calls over the instances (12.5). Same in go/named_call.go and rust/src/named_call.rs.
 */
import type { Value } from "./cbor.ts";
import { type BalanceOptions, type Balancer, balancedCall, createBalancer } from "./distribute.ts";
import type { PeerId } from "./identity.ts";
import { CODE, callError, isCallError } from "./rpc.ts";
import { namedPeers, nodeCall, nodeConnect, nodeConns, type RunningNode } from "./run.ts";

/** The balancers of a node by the name they are for: they keep what they learned about the instances. */
const balancers = new WeakMap<RunningNode, Map<string, Balancer>>();

/**
 * The balancer over the instances of a name under `peers`, the same for every call: for streams and
 * NOTIFY by name (`balancedSource`, `balancedNotify` …). Its connections belong to the node.
 */
export function namedBalancer(n: RunningNode, name: string): Balancer {
	const peers = namedPeers(n, name);
	let own = balancers.get(n);
	if (!own) balancers.set(n, (own = new Map()));
	let b = own.get(name);
	if (!b || b.closed) {
		b = createBalancer({ providers: peers, conns: () => peers.flatMap((p) => nodeConns(n, p)), dial: (p) => nodeConnect(n, p), shared: true, only: true });
		own.set(name, b);
	}
	return b;
}

/**
 * Calls a method of the service with this name under `peers` in node.json (11.4), where `alligator
 * allow` enters it. With one instance this is `nodeCall`; with several it picks one for each call and
 * goes to another one if that one is down (12.5). `needs` counts with one instance too: if that one
 * does not fit, the call ends with `503`.
 *
 *   await namedCall(c.node, "images", "images.resize", [800]);
 */
export async function namedCall(n: RunningNode, name: string, method: string, args: Value[] = [], opts: BalanceOptions = {}): Promise<Value> {
	const peers = namedPeers(n, name);
	if (peers.length === 1 && !opts.needs) {
		opts.onChoose?.(peers[0]!);
		return nodeCall(n, peers[0]!, method, args, opts.signal ? { signal: opts.signal } : {});
	}
	let last: PeerId | undefined;
	const onChoose = (p: PeerId) => {
		last = p;
		opts.onChoose?.(p);
	};
	try {
		return await balancedCall(namedBalancer(n, name), method, args, { ...opts, onChoose });
	} catch (e) {
		throw (await whyNot(n, last ? [last] : peers, method, e)) ?? e;
	}
}

/** Names the reason if this node has no token for the instances (PLANUNG SA3). */
async function whyNot(n: RunningNode, asked: PeerId[], method: string, e: unknown): Promise<Error | undefined> {
	const refused = isCallError(e, CODE.forbidden) || isCallError(e, CODE.connectionLost);
	const nobody = isCallError(e, CODE.unreachable) && e.callMessage === `no provider for ${method}`;
	if (!isCallError(e) || !(nobody || (refused && !e.callMessage))) return undefined;
	const why = await Promise.all(asked.map((p) => n.noToken(p).catch(() => undefined)));
	if (!why[0] || why.includes(undefined)) return undefined;
	return callError(e.callCode, nobody ? `${e.callMessage}: ${why[0]}` : why[0]);
}
