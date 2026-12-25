/**
 * The own DHT of a running node (SPEC 2.3, 2.4, 11.4, PLANUNG DH2, DH3, DH17, DH19): what `"dht"`
 * in node.json means for the UDP service in `dht-service.ts` (role, addresses, port, limits) and
 * for the loop in `dht-run.ts`, and the methods `node.dht.info` and `admin.dht.lookup`;
 * `node.dht.join` is in `dht-join.ts`, the switch of the network key in `dht-switch.ts`. Part of `run.ts`. Same rules as go/dht_node.go and rust/src/dht_node.rs.
 */
import { dirname, join } from "node:path";
import { ADMIN_DESCRIBE } from "./admin.ts";
import { equalBytes } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { NodeConfigFile } from "./config.ts";
import { dhtLookup } from "./dht-lookup.ts";
import { DHT_TICK_MS, dhtMeet, type DhtRun, type DhtRunOptions } from "./dht-run.ts";
import { dhtContactCount, dhtIsServer, dhtListenIps, ipText, startDht, type DhtServiceOptions } from "./dht-service.ts";
import { activeDht, startNodeDhtRuns, type NodeDht } from "./dht-switch.ts";
import { DHT_BUCKET_SIZE } from "./dht-table.ts";
import type { DhtVerifyOptions } from "./dht-verify.ts";
import { alligatorError } from "./errors.ts";
import { parsePeerId, type Identity, type PeerId } from "./identity.ts";
import { listenMultiaddrs } from "./invites.ts";
import { addrScope } from "./lookup.ts";
import { findMethod } from "./manifest.ts";
import { ipBytes, localIps } from "./mdns.ts";
import { tcpRemote } from "./nat.ts";
import { callError, invokeName, remoteManifest, type RpcConn, type ServiceMethod } from "./rpc.ts";

/** Method IDs of the DHT; 91 only with `"verify"`. */
export const DHT_IDS = { info: 90, join: 91, lookup: 92 } as const;
export const DHT_INFO = "node.dht.info";
/** Name of the file with the last contacts, next to node.json. */
export const DHT_CACHE_FILE = "dht.cache";
/** Deadline for `node.dht.info` of a connected peer. */
const INFO_TIMEOUT_MS = 10_000;

export const DHT_INFO_DESCRIBE = {
	desc: "UDP port of the DHT and whether this node is a server in it",
	args: { t: "tuple", elems: [] },
	result: { t: "tuple", elems: [{ t: "uint" }, { t: "bool" }] },
};

/** Tests of the DHT in a node: other times, another clock for its waiting times. */
export type DhtTest = Pick<DhtRunOptions, "tickMs"> & Pick<DhtServiceOptions, "timeoutMs" | "clock">;

/**
 * Starts the DHT of the node: `bound` are its TCP addresses (not WebSocket), they give the port;
 * `ips` those of all its listeners, there it listens too; `reach` its reachability (12.2),
 * `announce` the addresses of its record, `kNets` its network keys, first the one that applies.
 * Undefined with `"dht": false`: then there is no UDP socket and nothing is published.
 *
 * - `client`: any port. `server` and `auto`: `port`, by default the number of the first TCP
 *   address; if that one is not available for UDP, any (`portTaken`).
 * - `auto` is server while the node is reachable from outside, with `"scope": "lan"` always. It
 *   keeps its port in both roles. Without a port it stays client.
 * - `verify` counts only with `"verify": true`.
 */
export async function startNodeDht(c: NodeConfigFile, identity: Identity, bound: { host: string; port: number }[], reach: () => string, o: { path: string; ips: string[]; announce: () => Uint8Array[]; kNets: () => Uint8Array[]; verify: DhtVerifyOptions; now?: () => number; random?: () => number } & DhtTest): Promise<NodeDht | undefined> {
	const d = c.dht;
	if (!d.on) return undefined;
	const port = d.mode === "client" ? 0 : (d.port ?? bound[0]?.port ?? 0);
	if (d.mode === "server" && port === 0) throw alligatorError("config", 'DHT: a server needs a UDP port: set "dht.port" or a TCP address in "listen"');
	const always = d.mode === "server" || d.scope === "lan";
	const service = await startDht({
		identity,
		kNet: o.kNets()[0]!,
		ips: dhtListenIps(o.ips),
		port,
		orAnyPort: d.port === null,
		server: () => port !== 0 && (always || reach() === "public"),
		tcpPort: bound[0]?.port ?? null,
		scope: d.scope,
		perSubnet: d.perSubnet,
		paths: d.paths,
		...(d.verify ? { verify: o.verify } : {}),
		limits: { requestsPerIp: c.limits.dhtRequestsPerIp, storesPerIp: c.limits.dhtStoresPerIp, entries: c.limits.dhtEntries },
		...(o.now ? { now: o.now } : {}),
		...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
		...(o.clock ? { clock: o.clock } : {}),
	});
	const options = {
		addrs: () => dhtOwnAddrs(o.announce(), d.scope === "lan" ? bound : []),
		bootstrap: d.bootstrap,
		cache: join(dirname(o.path), DHT_CACHE_FILE),
		...(o.random ? { random: o.random } : {}),
		...(o.tickMs ? { tickMs: o.tickMs } : {}),
	};
	return startNodeDhtRuns(service, options, o.kNets, o.tickMs ?? DHT_TICK_MS);
}

/** The addresses of the own record, in a private network (`lan`) also those of its interfaces. */
export function dhtOwnAddrs(announce: Uint8Array[], lan: { host: string; port: number }[]): Uint8Array[] {
	// fe80::/10 is of no use to others: the address does not say on which interface
	const linkLocal = (ip: Uint8Array) => ip.length === 16 && ip[0] === 0xfe && (ip[1]! & 0xc0) === 0x80;
	const own = lan.flatMap((b) =>
		localIps(b.host)
			.filter((ip) => !linkLocal(ip))
			.map((ip) => ({ host: ipText(ip), port: b.port })),
	);
	const more = listenMultiaddrs(own).filter((a) => addrScope(a) === "lan" && !announce.some((x) => equalBytes(x, a)));
	return [...announce, ...more];
}

/**
 * The methods of a node with the DHT: `node.dht.info` for every admitted peer, without a right
 * like `node.nat.*`, and `admin.dht.lookup`. `dht` is undefined until the DHT has started.
 */
export function dhtMethods(dht: () => NodeDht | undefined, ids: { info: number; lookup: number } = DHT_IDS): ServiceMethod[] {
	const started = (): DhtRun => {
		const d = dht();
		const r = d && activeDht(d);
		if (!r || r.service.closed) throw callError(CODE.unreachable, "the DHT is not running yet");
		return r;
	};
	return [
		{
			name: DHT_INFO,
			id: ids.info,
			describe: DHT_INFO_DESCRIBE,
			handler: (call) => {
				if (call.args.length !== 0) throw callError(CODE.badRequest, "no arguments");
				const s = started().service;
				return [s.port, dhtIsServer(s)];
			},
		},
		{
			name: "admin.dht.lookup",
			id: ids.lookup,
			describe: ADMIN_DESCRIBE["admin.dht.lookup"]!,
			handler: async (call, signal) => {
				const [p] = call.args;
				if (call.args.length !== 1 || !(p instanceof Uint8Array)) throw callError(CODE.badRequest, "peer-id must be bstr");
				let peer: PeerId;
				try {
					peer = parsePeerId(p);
				} catch {
					throw callError(CODE.badRequest, "not a valid peer ID");
				}
				return dhtLookup(started().service, peer, { signal });
			},
		},
	];
}

/**
 * A new connection: if the other side is a server of the DHT, it becomes a start contact, with
 * the IP of the connection and the port it names (PLANUNG DH17). Only while the table has fewer
 * contacts than one bucket holds, and not over a relay.
 */
export async function dhtMeetConn(r: DhtRun, c: RpcConn): Promise<void> {
	const ip = tcpRemote(c)?.ip;
	if (ip === undefined || !c.peer || dhtContactCount(r.service) >= DHT_BUCKET_SIZE) return;
	try {
		const signal = AbortSignal.timeout(INFO_TIMEOUT_MS);
		if (!findMethod(await remoteManifest(c, signal), DHT_INFO)) return;
		const v = await invokeName(c, DHT_INFO, [], signal);
		if (!Array.isArray(v) || v.length !== 2 || v[1] !== true) return;
		const port = v[0];
		if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) return;
		await dhtMeet(r, { ip: ipBytes(ip)!, port, peerId: c.peer });
	} catch {
		// no answer: no start contact
	}
}

