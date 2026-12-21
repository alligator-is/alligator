/**
 * Runs a node from `node.json` (SPEC 11.4; PLANUNG 10.7, command `alligator run`): own
 * methods plus the admin API (11.1), listening on every `listen` address, local transport
 * (11.1), mDNS (2) and pkarr (2) as configured. The counterpart of the test peers, for
 * applications and the command line.
 *
 *   const n = await runNode("node.json", { methods: [{ name: "echo", id: 8, handler: (c) => c.args[0]! }] });
 *   …
 *   await n.close();
 */
import type { AddressInfo, Server } from "node:net";
import { dirname } from "node:path";
import { adminMethods, adminWriteMethods, createAdmin, trackConn } from "./admin.ts";
import { loadNodeConfig } from "./config.ts";
import { alligatorError } from "./errors.ts";
import { peerIdText, type PeerId } from "./identity.ts";
import { serveNode } from "./limits.ts";
import { configLocalPath, serveLocal } from "./local.ts";
import { localIps, netKey, serveMdns } from "./mdns.ts";
import { nodeFromConfig } from "./node.ts";
import { createPkarr, PKARR_REPUBLISH_MS, publishPkarr } from "./pkarr.ts";
import { createLoadMeter, loadMethods } from "./load.ts";
import { connectAddrsWith, parseMultiaddr } from "./multiaddr.ts";
import { tokenRefsOf } from "./access.ts";
import { natMethods } from "./nat.ts";
import { relayMethods } from "./relay.ts";
import { startPortMap } from "./portmap.ts";
import { reachRecord, startReach } from "./reach.ts";
import { publishRecord, startRelays, type OwnRecord } from "./relayuse.ts";
import { adminPrivacyMethods } from "./privacy.ts";
import { closeRpc, createService, openCalls, serveRpc, type RpcConn, type ServiceMethod } from "./rpc.ts";

export type RunOptions = {
	/** The node's own functions and streams (IDs from 8, SPEC 7.1). */
	methods?: ServiceMethod[];
	/** Reports errors of own handlers (SPEC 6.2, 9.3), e.g. to a log. */
	onHandlerError?: (method: string, error: unknown) => void;
	/** Check own results and items against `$describe` (SPEC 9.3); default on. */
	checkOutput?: boolean;
};

export type RunningNode = {
	peerId: PeerId;
	/** Peer-ID in text form (11.2). */
	peer: string;
	/** Bound TCP addresses as `host:port` (port 0 in `listen` becomes the real one). */
	addresses: string[];
	/** Path of the local transport, if on (11.1). */
	local?: string;
	/** What is running besides TCP: `mdns`, `pkarr`. */
	discovery: string[];
	/** Stops listening and discovery and closes all open connections. */
	close(): Promise<void>;
	/** The node dials itself; see `nodeDial`. */
	dial(peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal): Promise<RpcConn>;
};

/**
 * The node dials `peer` itself (13.1, PLANUNG D4): with its own identity and its own tokens
 * from `held/`, also over relay addresses. The connection serves the node's functions and
 * shows in `admin.peers` as `out`.
 */
export function nodeDial(n: RunningNode, peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal): Promise<RpcConn> {
	return n.dial(peer, addrs, signal);
}

function listen(server: Server, host: string, port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			const a = server.address() as AddressInfo;
			resolve(`${a.family === "IPv6" ? `[${a.address}]` : a.address}:${a.port}`);
		});
	});
}

/** Starts the node described by `path` and returns when it listens everywhere. */
/** Name prefixes that belong to the node itself (SPEC 7.1): own methods must not use them. */
export const NODE_PREFIXES = ["admin.", "node."];

export async function runNode(path: string, opts: RunOptions = {}): Promise<RunningNode> {
	for (const m of opts.methods ?? []) {
		const p = NODE_PREFIXES.find((x) => m.name.startsWith(x));
		if (p) throw alligatorError("manifest", `method ${m.name}: the prefix ${p} belongs to the node (SPEC 7.1)`);
	}
	const loaded = await loadNodeConfig(path);
	const c = loaded.config;
	const setup = await nodeFromConfig(loaded);
	const id = setup.identity;
	const admin = createAdmin({ peerId: id.peerId, profile: c.profile, level: c.metadata, audit: setup.rpc.audit });
	// Load reports only on request of the node (13.5, 14.2)
	const load = c.load
		? loadMethods(createLoadMeter({ hw: c.hw ?? undefined, max: c.limits.inboundCalls, open: () => [...admin.conns.keys()].reduce((n, conn) => n + openCalls(conn), 0) }))
		: [];
	const service = createService([...(opts.methods ?? []), ...adminMethods(admin), ...adminWriteMethods(setup), ...adminPrivacyMethods(setup, admin), ...load, ...(c.relay.serve ? relayMethods() : []), ...(c.nat ? natMethods(setup.handshake) : [])]);
	const conns = new Set<RpcConn>();
	const nodeCfg = {
		accept: { handshake: setup.handshake },
		hello: { features: BigInt(c.metadata), tokenRefs: [] },
		rpc: { ...setup.rpc, onHandlerError: opts.onHandlerError, checkOutput: opts.checkOutput },
		limits: setup.limits,
		onConn: (conn: RpcConn) => {
			trackConn(admin, conn, "in");
			conns.add(conn);
			void conn.done.then(() => conns.delete(conn));
		},
	};
	const servers: Server[] = [];
	const stops: Array<() => void | Promise<void>> = [];
	const close = async () => {
		// the forwardings at the router are deleted before close resolves (D7)
		const stopping = Promise.all(stops.splice(0).map((s) => s()));
		// stop listening, then close the open connections (server.close waits for them)
		const closing = Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
		for (const conn of conns) closeRpc(conn);
		await Promise.all([closing, stopping]);
	};
	try {
		const local = configLocalPath(c.local, id.peerId, dirname(path));
		if (local) servers.push(await serveLocal(service, nodeCfg, local));
		const addresses: string[] = [];
		for (const { host, port } of setup.listen) {
			const server = serveNode(service, nodeCfg);
			servers.push(server);
			addresses.push(await listen(server, host, port));
		}
		// reachability (13.2, E1–E5): only with connections, otherwise 0 bytes
		const base = [...setup.lookup.announce];
		admin.reach = { state: "unknown", addrs: base };
		const record: OwnRecord = { admin, lookup: setup.lookup, base, direct: base, fixed: !!c.announce, relays: c.relay.use.map(parseMultiaddr) };
		const ports = servers.flatMap((s) => {
			const a = s.address();
			return a && typeof a === "object" ? [a.port] : [];
		});
		// port mapping (13.2, D7): only with "portMapping"
		const mapper = c.portMapping ? startPortMap(ports) : undefined;
		if (mapper) stops.push(mapper.stop);
		stops.push(
			startReach({
				conns: () => [...admin.conns.keys()],
				base,
				ports,
				extra: mapper?.mapped,
				done: (r) => {
					// with announce in node.json the record stays as configured (E4, U6)
					record.direct = reachRecord(base, r);
					admin.reach = { state: r.state, addrs: admin.reach.addrs };
					publishRecord(record);
				},
			}),
		);
		// relays (13.3, PLANUNG U1–U6): a reservation at each, not while public
		admin.relays = c.relay.use.map((address) => ({ address, reserved: false }));
		if (record.relays.length)
			stops.push(
				startRelays({
					record,
					service,
					server: serveNode(service, nodeCfg),
					handshake: setup.handshake,
					features: BigInt(c.metadata),
					tokens: () => setup.held,
					rpc: () => nodeCfg.rpc,
					track: (conn) => {
						conns.add(conn);
						void conn.done.then(() => conns.delete(conn));
					},
				}),
			);
		const discovery: string[] = [];
		const first = servers.at(-1)?.address() as AddressInfo | undefined;
		if (c.mdns && first) {
			const m = await serveMdns({ kNet: netKey(c.appKey), peer: id.peerId, tcpPort: first.port, ips: () => localIps(first.address) });
			stops.push(() => m.close());
			discovery.push("mdns");
		}
		if (c.pkarr.length > 0) {
			const publish = () => {
				const payload = createPkarr(id, netKey(c.appKey), setup.lookup.announce, Date.now() * 1000, crypto.getRandomValues(new Uint8Array(12)));
				return Promise.all(c.pkarr.map((r) => publishPkarr(r, id.peerId, payload)));
			};
			await publish();
			const t = setInterval(() => publish().catch(() => {}), PKARR_REPUBLISH_MS);
			t.unref();
			stops.push(() => clearInterval(t));
			discovery.push("pkarr");
		}
		const dial = async (peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal) => {
			const tokens = setup.held;
			const hello = { features: BigInt(c.metadata), tokenRefs: tokenRefsOf(tokens), manifestHash: service.manifestHash };
			const sc = await connectAddrsWith(addrs, { ...setup.handshake, remote: peer }, hello, { tokens, ...(signal ? { signal } : {}) });
			const conn = serveRpc(sc, service, nodeCfg.rpc);
			trackConn(admin, conn, "out");
			conns.add(conn);
			void conn.done.then(() => conns.delete(conn));
			return conn;
		};
		return { peerId: id.peerId, peer: peerIdText(id.peerId), addresses, local, discovery, close, dial };
	} catch (e) {
		await close();
		throw e;
	}
}
