/**
 * Reachability help for other nodes (SPEC 12.2, PLANUNG 67 step 4b.1, N1–N5):
 * `node.nat.observed` returns the address a caller comes from, `node.nat.dialback` dials
 * the caller back and reports whether the handshake succeeds.
 */
import { canonicalIp } from "./audit.ts";
import { CODE } from "./callstate.ts";
import { OBSERVED_ID } from "./guests.ts";
import { dialTarget, multiaddrComponents, parseMultiaddr } from "./multiaddr.ts";
import type { HandshakeConfig } from "./noise.ts";
import { callError, type Call, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { destroy } from "./secure.ts";
import { connectHello } from "./transport.ts";

/** Default IDs (SPEC 7.1: the caller takes them from the manifest). */
export const NAT_IDS = { observed: OBSERVED_ID, dialback: 60 } as const;
/** Window for the dialbacks of a caller (SPEC 9.2, E6). */
export const DIALBACK_GAP_MS = 60_000;
/** At most this many per caller and minute, each address at most once (E6). */
export const DIALBACK_PER_CALLER = 8;
/** At most this many dialbacks at the same time in a node (N5). */
export const DIALBACK_PARALLEL = 4;
/** Deadline for the handshake of a dialback (N4). */
export const DIALBACK_TIMEOUT_MS = 5_000;

/** Methods any admitted peer may call without a right (12.2). */
export const isNatMethod = (name: string) => name === "node.nat.observed" || name === "node.nat.dialback" || name === "node.nat.punch" || name === "node.nat.sync";

/** Multiaddr of an IP address and port (IPv4 in IPv6 as `ip4`). */
export function socketMultiaddr(ip: string, port: number): Uint8Array {
	const a = canonicalIp(ip) ?? ip;
	return parseMultiaddr(`/${a.includes(":") ? "ip6" : "ip4"}/${a}/tcp/${port}`);
}

/** IP and port of the other side, undefined over the local transport. */
export function tcpRemote(c: RpcConn): { ip: string; port: number } | undefined {
	const s = c.sc.socket;
	if (s.remoteAddress === undefined || s.remotePort === undefined) return undefined;
	return { ip: canonicalIp(s.remoteAddress) ?? s.remoteAddress, port: s.remotePort };
}

const describe = {
	"node.nat.observed": {
		desc: "the address the caller comes from, as this node sees it (12.2)",
		args: { t: "tuple", elems: [] },
		result: { t: "any", desc: "multiaddr, null over the local transport" },
	},
	"node.nat.dialback": {
		desc: "dials the caller back at this address of its own and reports whether the handshake succeeds (12.2)",
		args: { t: "tuple", elems: [{ t: "bytes", max: 64 }] },
		result: { t: "bool" },
		timeoutS: 10,
	},
};

/** Dialbacks of a node: per caller the targets of the last minute, and how many run. */
export type Dialbacks = { last: Map<string, { target: string; at: number }[]>; running: number };

/** The empty {@link Dialbacks} of a node. */
export function createDialbacks(): Dialbacks {
	return { last: new Map(), running: 0 };
}

/** Removes the dialbacks that limit nothing any more, because they are over a minute old (13.3). */
export function sweepDialbacks(d: Dialbacks, now = Date.now()): void {
	for (const [p, v] of d.last) {
		const kept = v.filter((x) => now - x.at < DIALBACK_GAP_MS);
		if (kept.length) d.last.set(p, kept);
		else d.last.delete(p);
	}
}

/**
 * `node.nat.observed` and `node.nat.dialback` with the own identity of the node (`hs.remote` is
 * set per call); `d` for a node that removes from it what is over (13.3).
 */
export function natMethods(hs: HandshakeConfig, d: Dialbacks = createDialbacks()): ServiceMethod[] {
	/** Checks a dialback (N4, N5) and returns the target. */
	const admit = (call: Call): { host: string; port: number } => {
		const [ma] = call.args;
		if (call.args.length !== 1 || !(ma instanceof Uint8Array)) throw callError(CODE.badRequest, "one multiaddr");
		let ip: string;
		let port: number;
		try {
			const cs = multiaddrComponents(ma);
			if (cs.length !== 2 || cs[1]!.name !== "tcp" || (cs[0]!.name !== "ip4" && cs[0]!.name !== "ip6")) throw new Error();
			const t = dialTarget(ma).address as { host: string; port: number };
			ip = canonicalIp(t.host) ?? t.host;
			port = t.port;
		} catch {
			throw callError(CODE.badRequest, "only ip4 or ip6 with tcp");
		}
		if (tcpRemote(call.conn)?.ip !== ip) throw callError(CODE.forbidden, "not the address of the caller");
		const now = Date.now();
		sweepDialbacks(d, now);
		const peer = call.peer ? Buffer.from(call.peer).toString("hex") : "";
		const target = `${ip} ${port}`;
		const mine = d.last.get(peer) ?? [];
		if (mine.length >= DIALBACK_PER_CALLER || mine.some((x) => x.target === target) || d.running >= DIALBACK_PARALLEL) throw callError(CODE.tooMany, "dialback");
		d.last.set(peer, [...mine, { target, at: now }]);
		d.running++;
		return { host: ip, port };
	};
	return [
		{
			name: "node.nat.observed",
			id: NAT_IDS.observed,
			describe: describe["node.nat.observed"],
			handler: (call) => {
				if (call.args.length !== 0) throw callError(CODE.badRequest, "no arguments");
				const r = tcpRemote(call.conn);
				return r ? socketMultiaddr(r.ip, r.port) : null;
			},
		},
		{
			name: "node.nat.dialback",
			id: NAT_IDS.dialback,
			describe: describe["node.nat.dialback"],
			handler: async (call, signal) => {
				const target = admit(call);
				try {
					if (!call.peer) return false;
					// the probe calls nothing; it is closed at once
					const sc = await connectHello(target, { ...hs, remote: call.peer }, { features: 0n, tokenRefs: [] }, DIALBACK_TIMEOUT_MS, signal);
					destroy(sc);
					return true;
				} catch {
					return false;
				} finally {
					d.running--;
				}
			},
		},
	];
}
