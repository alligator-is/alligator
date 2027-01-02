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
import type { AddressInfo, Server, Socket } from "node:net";
import { OLDER_KEYS_TRIED, type SecureConn } from "./transport.ts";
import { dirname, resolve } from "node:path";
import { ADMIN_WRITE_IDS, adminMethods, adminWriteMethods, createAdmin, trackConn } from "./admin.ts";
import { heldGroups, sweepBusyChecks } from "./authorizer.ts";
import { FEATURE_GUESTS } from "./hello.ts";
import { loadNodeConfig, type NodeConfigFile } from "./config.ts";
import { isQuicListen } from "./config-values.ts";
import { isWeakAppKey } from "./config-mainline.ts";
import { keepHints, keepPeer, peerEntries } from "./config-check.ts";
import { createHolds, holdMethods } from "./hold.ts";
import { alligatorError } from "./errors.ts";
import { peerIdText, type PeerId } from "./identity.ts";
import { countOwnConn, createGate, ownConnAllowed, serveNode, startCounterSweep } from "./limits.ts";
import { acquireDial, createDialLimits, sweepDialLimits, takeDialIp } from "./dial-limits.ts";
import { getAddressRecord, putAddressRecord } from "./addrrecord.ts";
import { serveWs, type WsTimers } from "./websocket.ts";
import { configLocalPath, localFault, serveLocal } from "./local.ts";
import { localIps, netKey, serveMdns } from "./mdns.ts";
import { nodeFromConfig } from "./node.ts";
import { adminKeyMethods, createKeyRenew, deviceLost, keyDuty } from "./key-renew.ts";
import { createKeyShare, keySweep, keySyncMethod, meetKeys, renewalFeatures, shareKeys, syncKeys } from "./key-share.ts";
import { firmIds, type KeyTrust, noteRole, ownRootOf } from "./key-trust.ts";
import { keysChanged, type KeyWatch, startKeyWatch, stopKeyWatch } from "./key-watch.ts";
import { isExcluded, RENEWALS_FILE } from "./renewals.ts";
import { activeKey, announceKeys, searchKeys, SWITCH_AHEAD_MS, SWITCH_CLOCK_MS } from "./node-keys.ts";
import { createPkarr, handToRelays, startPkarrLoop } from "./pkarr-relay.ts";
import { createLoadMeter, loadMethods } from "./load.ts";
import { isQuicAddr, parseMultiaddr, relayBase } from "./multiaddr.ts";
import { connectAddrsWith, dialAttempt } from "./dial.ts";
import { addrSources, mdnsAsks, raceFound, RELAY_AFTER_MDNS_MS } from "./discover.ts";
import { addrScope, dialableForeignAddrs } from "./lookup.ts";
import { toHex } from "./bytes.ts";
import { tokenRefsOf } from "./access.ts";
import { createDialbacks, NAT_IDS, natMethods, socketMultiaddr, sweepDialbacks } from "./nat.ts";
import { createPunch, punchConn, punchMethods, punchTake, sweepPunch } from "./punch.ts";
import { createGuestBook, RELAY_PEER_LIMITS, sweepGuests } from "./guests.ts";
import { FORWARD_OPEN, forwardMethods } from "./forward.ts";
import { relayMethods } from "./relay.ts";
import { dhtRunStatus, type DhtRunStatus } from "./dht-run.ts";
import { dhtLookup } from "./dht-lookup.ts";
import { dhtMeetConn, dhtMethods, startNodeDht, type DhtTest } from "./dht-node.ts";
import { DHT_CHECKS } from "./dht-check.ts";
import { activeDht, closeNodeDht, dhtServices, type NodeDht } from "./dht-switch.ts";
import { createDhtJoin, DHT_CHECK_IDLE_MS, dhtJoin, dhtJoinMethod } from "./dht-join.ts";
import { ipText } from "./dht-service.ts";
import type { DhtNode } from "./dht-table.ts";
import { mainlineLookup } from "./mainline-lookup.ts";
import { mainlineStatus, type MainlineStatus, type MainlineTest, startNodeMainline } from "./mainline-node.ts";
import { closeMainlineRun } from "./mainline-run.ts";
import { startPortMap } from "./portmap.ts";
import { monotonicNow } from "./clock.ts";
import { startNetWatch } from "./netchange.ts";
import { reachHeard, reachRecord, startReach, type Heard } from "./reach.ts";
import { publishRecord, relayUses, startRelays, type OwnRecord, type RelayLoops } from "./relayuse.ts";
import { adminPrivacyMethods } from "./privacy.ts";
import { acceptInviteWith, ADMIN_INVITE_IDS, adminInviteMethods, confirmInvite, heldFor, INVITE_RENEW_CHECK_MS, listenMultiaddrs, refreshKnownPeers, renewHeldInvites, sweepInviteBrake, tellChanged, syncInvites, type InviteAccepted, type InviteAcceptOptions, type InvitePending } from "./invites.ts";
import { createHeldWatch, endingTokens, heldWatchTick, missingToken, presentLate, type TokenEnd } from "./held-watch.ts";
import { createNodeSlot, methodWithNode } from "./call-node.ts";
import { closeRpc, createService, loadCalls, remoteManifest, serveRpc, type RpcConn, type ServiceMethod } from "./rpc.ts";
import type { Value } from "./cbor.ts";
import { KIND } from "./manifest.ts";
import { localConn, poolAll, poolConns, poolPeek } from "./pool.ts";
import { createManager, managerAdd, managerCall, managerClose, managerConnect, managerDrain, managerKeep, managerKept, managerKeepStatus, managerRelay, managerTicket, type ConnectOptions, type DialHow, type PeerState } from "./connmgr.ts";

/**
 * What `runNode` adds to the configuration in node.json: the node's own methods, hooks for
 * handler errors, invitations and peer states, and settings for tests.
 */
export type RunOptions = {
	/** The node's own functions and streams (IDs from 8, SPEC 7.1). */
	methods?: ServiceMethod[];
	/** Reports errors of own handlers (SPEC 6.2, 9.3), e.g. to a log. */
	onHandlerError?: (method: string, error: unknown) => void;
	/** An own token in `held/` ends within 14 days, or has ended; worth a line in the log. Once each. */
	onTokenEnds?: (t: TokenEnd) => void;
	/**
	 * Decides a redemption of an invitation with `confirm` (PLANUNG EL14): show label, peer
	 * and groups to a human; `true` confirms. `admin.invites.confirm` may decide as well,
	 * the first decision counts; without one it is declined after 110 s.
	 */
	onInvite?: (p: InvitePending) => boolean | Promise<boolean>;
	/** Check own results and items against `$describe` (SPEC 9.3); default on. */
	checkOutput?: boolean;
	/** Shorter ping and dead times of the WebSocket listeners (tests, SPEC 3.1). */
	wsTimers?: WsTimers;
	/** Reports changes of a peer's state (PLANUNG VM2): connecting, direct, relayed, closing, idle. */
	onPeer?: (peer: PeerId, state: PeerState) => void;
	/**
	 * Clock of the connection manager (PLANUNG VM20): waiting times, limits per IP, quiet time of
	 * mDNS, times of records; default `Date.now`, for waiting times and limits a monotonic clock (CI13).
	 */
	now?: () => number;
	/** Random numbers in [0, 1) of the connection manager (VM20), e.g. for the ±20 % of the waiting times; default `Math.random`. */
	random?: () => number;
	/** Tests only: also dial loopback addresses from foreign records (SPEC 2 forbids it). */
	dialLoopback?: boolean;
	/** Tests only: `$ping` after this many ms without a message while calls are open (default 30 s, SPEC 4). */
	pingAfterMs?: number;
	/**
	 * Tests only: mDNS by unicast instead of multicast: `bind` for answering (the port is in
	 * `mdnsPort`), `to` for asking, `timeoutMs` how long a question waits (default 3 s).
	 */
	mdnsTest?: { bind?: { host: string; port: number }; to?: { host: string; port: number }; timeoutMs?: number };
	/** Tests only: other times of the own DHT; its clock is `now`. */
	dhtTest?: DhtTest;
	/** Tests only: look at `renewals.key` after this many ms instead of 10 s; its clock is `now`. */
	keyTickMs?: number;
	/** Tests: which part of its waiting times the node waits before it renews the network key itself (0 to 1). */
	keyRenewPart?: number;
	/** Tests only: other times of the Mainline DHT; its clock is `now`. */
	mainlineTest?: MainlineTest;
	/** Tests only: the addresses of the own interfaces instead of the real ones (network change, PLANUNG VM14). */
	interfaces?: () => string[];
	/** Tests only: does the machine still have this address (NW2)? */
	ownAddr?: (ip: string) => Promise<boolean>;
	/** Tests only: read the interfaces after this many ms instead of 5 s (VM14). */
	netTickMs?: number;
	/** Reports a network change the node acted on (VM14) with the parts reached: record, reach, pkarr, mdns, relays, keep, punch. */
	onNetChange?: (parts: string[]) => void;
};

/** A running node: its identity, where it listens, and functions to dial, call and close it. */
export type RunningNode = {
	peerId: PeerId;
	/** Peer-ID in text form (11.2). */
	peer: string;
	/** The seed file was missing and has just been created: a new peer ID (SPEC 11.4). Worth a line in the log, e.g. to notice a forgotten volume. */
	newKey: boolean;
	/** Other users of this computer may read the seed file, and whoever has it can pass for this node (SPEC 11.4). Worth a warning: `chmod 600`. Always `false` under Windows. */
	seedReadable: boolean;
	/** Bound TCP addresses as `host:port` (port 0 in `listen` becomes the real one). */
	addresses: string[];
	/** Bound WebSocket listeners as URL, e.g. `ws://127.0.0.1:4101/` (3.1). */
	webSockets: string[];
	/** Path of the local transport, if on (11.1). */
	local?: string;
	/** What is running besides TCP: `mdns`, `pkarr`, `dht`, `mainline`. */
	discovery: string[];
	/** UDP port of the mDNS answers, if on. */
	mdnsPort?: number;
	/** UDP port of the own DHT, if on (2.3). */
	dhtPort?: number;
	/** What went wrong when the node handed its entry to the pkarr relays at the start; it tries again. Worth a line in the log. */
	pkarrError?: string;
	/** The UDP port the DHT should have had, if it was not available; worth a line in the log. */
	dhtPortTaken?: number;
	/** Stops listening and discovery and closes all open connections. */
	close(): Promise<void>;
	/** The node dials itself; see `nodeDial`. */
	dial(peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal): Promise<RpcConn>;
	/** Hole punching over a relayed connection; see `nodeHolePunch`. */
	holePunch(relayed: RpcConn, signal?: AbortSignal): Promise<RpcConn>;
	/** Reachability (12.2, E5): `public`, `private` or `unknown`. */
	reach(): string;
	/** Accepts an invitation; see `acceptInvite`. */
	acceptInvite(text: string, opts?: InviteAcceptOptions): Promise<InviteAccepted>;
	/** Renews due tokens of invitations now; see `renewInvites`. */
	renewInvites(nowMs?: number): Promise<number>;
	/**
	 * Delivers waiting messages of the own devices now (PLANUNG IG10); the node does it by
	 * itself at every new connection and every 10 minutes. Returns how many went out.
	 */
	syncInvites(): Promise<number>;
	/** The preferred connection to the peer; see `nodeConnect`. */
	connect(peer: PeerId, opts?: ConnectOptions): Promise<RpcConn>;
	/** A call at the peer; see `nodeCall`. */
	call(peer: PeerId, name: string, args?: Value[], opts?: ConnectOptions): Promise<Value>;
	/** The peer IDs of a name under `peers` in node.json; see `namedPeer` and `namedPeers`. */
	named(name: string): PeerId[];
	/** Why this node cannot call `peer`, if it has no token for it or none that still holds (PLANUNG SA3). */
	noToken(peer: PeerId): Promise<string | undefined>;
	/** The open connections to the peer, also those being closed; see `nodeConns`. */
	conns(peer: PeerId): RpcConn[];
	/** Takes a signed address record into the address book; see `nodeAddRecord`. */
	addRecord(rec: Uint8Array): string;
	/** Looks for the address record of a peer in the DHT; see `nodeDhtLookup`. */
	dhtLookup(peer: PeerId): Promise<Uint8Array | null>;
	/** State of the own DHT; see `nodeDhtStatus`. */
	dhtStatus(): DhtRunStatus | null;
	/** Looks for the addresses of a peer in the Mainline DHT; see `nodeMainlineLookup`. */
	mainlineLookup(peer: PeerId): Promise<Uint8Array[] | null>;
	/** State of the Mainline DHT; see `nodeMainlineStatus`. */
	mainlineStatus(): MainlineStatus | null;
};

/**
 * Looks for the signed address record of `peer` in the own DHT (2.4) and nowhere else, at most
 * 10 s; null: not found. Fails with the code `config` if `"dht"` is off in node.json. To connect
 * you do not need it: `nodeConnect` asks the DHT by itself.
 */
export function nodeDhtLookup(n: RunningNode, peer: PeerId): Promise<Uint8Array | null> {
	return n.dhtLookup(peer);
}

/** State of the own DHT as in `admin.status` (2.4); null: `"dht"` is off in node.json. */
export function nodeDhtStatus(n: RunningNode): DhtRunStatus | null {
	return n.dhtStatus();
}

/**
 * Looks for the addresses of `peer` in the Mainline DHT (2.5) and nowhere else, at most 15 s; null:
 * not found. They come from others: whoever uses them drops those that do not belong into a public
 * network. Fails with the code `config` if `"mainline"` is off in node.json. To connect you do not
 * need it: `nodeConnect` asks there by itself.
 */
export function nodeMainlineLookup(n: RunningNode, peer: PeerId): Promise<Uint8Array[] | null> {
	return n.mainlineLookup(peer);
}

/** State of the Mainline DHT as in `admin.status` (2.5); null: `"mainline"` is off in node.json. */
export function nodeMainlineStatus(n: RunningNode): MainlineStatus | null {
	return n.mainlineStatus();
}

/**
 * Takes a signed address record (2), e.g. one the application got from another node, into
 * the address book of the node. A newer one (`seq`) lifts a running waiting time of its peer
 * (PLANUNG VM8). Returns the result of storing: `ok`, `known`, `old` or the reason.
 */
export function nodeAddRecord(n: RunningNode, rec: Uint8Array): string {
	return n.addRecord(rec);
}

/** All open connections of the node to `peer` (for tools and tests; 5.2 leaves one). */
export function nodeConns(n: RunningNode, peer: PeerId): RpcConn[] {
	return n.conns(peer);
}

/**
 * The preferred connection of the node to `peer` (12.1, PLANUNG VM2): an open one, also one
 * the peer dialed or one over a relay, otherwise it dials the hints in `addrs` once, also
 * when several ask at the same time.
 */
export function nodeConnect(n: RunningNode, peer: PeerId, opts?: ConnectOptions): Promise<RpcConn> {
	return n.connect(peer, opts);
}

/**
 * `nodeConnect` and a call by name. After `421` (the handler did not run) it repeats the call over
 * another connection, for at most `timeoutMs` since the first `421` (VM16). After `502` (the connection
 * was lost, the handler may have run) it repeats once, only if the method is described as
 * `"idempotent": true`.
 */
export function nodeCall(n: RunningNode, peer: PeerId, name: string, args: Value[] = [], opts?: ConnectOptions): Promise<Value> {
	return n.call(peer, name, args, opts);
}

/**
 * The peer ID of a name under `peers` in node.json (11.4), where `alligator allow` enters the
 * services this node may call; the addresses of a ticket there are hints of every connection to
 * it. If the name stands for several instances, it is the first one; `namedCall` spreads the calls
 * over all of them. Fails with the code `config` if the name is missing.
 *
 *   await nodeCall(n, namedPeer(n, "images"), "images.resize", [800]);
 */
export function namedPeer(n: RunningNode, name: string): PeerId {
	return n.named(name)[0]!;
}

/** The peer IDs of all instances of a name under `peers` in node.json (11.4), in the order there. */
export function namedPeers(n: RunningNode, name: string): PeerId[] {
	return n.named(name);
}

/**
 * Renews own tokens of invitations (PLANUNG EL17, IR5, IR6): a running node does it by itself
 * every 10 minutes for every token in its last third whose inviting node is connected, at
 * most once per hour per token. `nowMs` moves the clock (tests). Returns how many were
 * renewed.
 */
export function renewInvites(n: RunningNode, nowMs?: number): Promise<number> {
	return n.renewInvites(nowMs);
}

/**
 * Accepts an invitation (PLANUNG EL9, EL14–EL16): the node dials the inviting node like
 * `nodeDial`, redeems the code with `$invite` (with the bit mutual and `backGroups` with a
 * counter-token for A), checks the token and keeps it in `held/` with
 * `held/<token-ref>.root`. The returned connection is admitted at once (EL12).
 */
export function acceptInvite(n: RunningNode, text: string, opts?: InviteAcceptOptions): Promise<InviteAccepted> {
	return n.acceptInvite(text, opts);
}

/**
 * Accepts an invitation for an own device (EL23): each node takes the other as a device of the same
 * person. It may use all groups of `invite.groups` here from then on and report other devices as lost, so
 * ask before calling this. `acceptInvite` refuses such an invitation.
 */
export function acceptDevice(n: RunningNode, text: string, opts?: { signal?: AbortSignal }): Promise<InviteAccepted> {
	return n.acceptInvite(text, { ...opts, device: true });
}

/**
 * Accepts an invitation like `acceptInvite`, and from now on this node takes the key of the network
 * from the inviting node, instead of the one through whom it came in (2.6): for a guest whose inviting
 * node is excluded. A node that renews the key itself refuses.
 */
export function acceptFollowing(n: RunningNode, text: string, opts?: InviteAcceptOptions): Promise<InviteAccepted> {
	return n.acceptInvite(text, { ...opts, follow: true });
}

/**
 * The node dials `peer` itself (12.1, PLANUNG D4): with its own identity and its own tokens
 * from `held/`, also over relay addresses (over an open connection to the relay, VM6c). The
 * connection serves the node's functions, goes into the node's pool and shows in
 * `admin.peers` as `out`.
 */
export function nodeDial(n: RunningNode, peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal): Promise<RpcConn> {
	return n.dial(peer, addrs, signal);
}

/** Listens on `host:port`; `::` only over IPv6, `0.0.0.0` only over IPv4 (PLANUNG J1). */
function listen(server: Server, host: string, port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen({ port, host, ipv6Only: host.includes(":") }, () => {
			server.off("error", reject);
			const a = server.address() as AddressInfo;
			resolve(`${a.family === "IPv6" ? `[${a.address}]` : a.address}:${a.port}`);
		});
	});
}

/**
 * Hole punching (12.4, PLANUNG 4b.6b): tries a direct connection to the peer of `relayed`
 * (a connection over a relay), at most 3 times; needs `"nat": {"punch": true}` (the default)
 * and a TCP listening address.
 * On success the direct connection serves the node's functions and the relayed one closes
 * gracefully; otherwise it fails and the relay stays.
 */
export function nodeHolePunch(n: RunningNode, relayed: RpcConn, signal?: AbortSignal): Promise<RpcConn> {
	return n.holePunch(relayed, signal);
}

/** Name prefixes that belong to the node itself (SPEC 7.1): own methods must not use them. */
export const NODE_PREFIXES = ["admin.", "node."];

/**
 * This library has no QUIC (SPEC 3.2): a clear error for a node that is to listen there, that says
 * others reach it there, or that has a relay without another address.
 */
function checkNoQuic(c: NodeConfigFile): void {
	const no = (what: string) => alligatorError("config", `${what}: a node in TypeScript has no QUIC (SPEC 3.2), use an address with /tcp/ or a node in Rust or Go`);
	const quic = (list: string[]) => list.find((x) => isQuicListen(x) && !relayBase(parseMultiaddr(x)));
	const at = quic(c.listen) ?? quic(c.announce ?? []);
	if (at !== undefined) throw no(at);
	for (const u of relayUses(c.relay.use.map(parseMultiaddr))) if (u.bases.every(isQuicAddr)) throw no(c.relay.use[u.index[0]!]!);
}

/**
 * Starts the node described by `path` and returns when it listens everywhere. On an error
 * everything started so far is stopped again.
 */
export async function runNode(path: string, opts: RunOptions = {}): Promise<RunningNode> {
	for (const m of opts.methods ?? []) {
		const p = NODE_PREFIXES.find((x) => m.name.startsWith(x));
		if (p) throw alligatorError("manifest", `method ${m.name}: the prefix ${p} belongs to the node (SPEC 7.1)`);
	}
	const loaded = await loadNodeConfig(path, { createSeed: true });
	const c = loaded.config;
	checkNoQuic(c);
	// who calls a relay with guests uses the fixed ID of node.nat.observed (RF2)
	const taken = c.relay.guests ? (opts.methods ?? []).find((m) => m.id === NAT_IDS.observed) : undefined;
	if (taken) throw alligatorError("manifest", `method ${taken.name}: ID ${taken.id} belongs to node.nat.observed at a relay with guests (SPEC 12.3)`);
	const setup = await nodeFromConfig(loaded, opts.now);
	const id = setup.identity;
	const onInvite = opts.onInvite;
	if (onInvite) {
		// the hook decides each new waiting redemption; an error is a refusal
		setup.inviteWaiting.watchers.add((p, end) => {
			if (end !== undefined) return;
			void Promise.resolve()
				.then(() => onInvite(p))
				.then(
					(ok) => confirmInvite(setup.inviteWaiting, p.id, p.peer, ok === true),
					() => confirmInvite(setup.inviteWaiting, p.id, p.peer, false),
				);
		});
	}
	const admin = createAdmin({ peerId: id.peerId, profile: c.profile, level: c.metadata, audit: setup.rpc.audit });
	const connect = c.connect === false ? undefined : c.connect;
	// holding connections without bytes (PLANUNG VM10): at most limits.holds in the node
	const holds = createHolds(c.limits.holds);
	admin.groups = () => heldGroups(setup.authorizer, id.peerId, setup.held, new Date());
	const held = createHeldWatch({ setup, conns: () => admin.conns.keys(), now: opts.now ?? Date.now, onTokenEnds: opts.onTokenEnds });
	admin.tokensEnd = () => endingTokens(held);
	// Load reports only on request of the node (12.5, 13.2)
	const load = c.load
		? loadMethods(createLoadMeter({ hw: c.hw ?? undefined, max: c.limits.inboundCalls, open: () => [...admin.conns.keys()].reduce((n, conn) => n + loadCalls(conn), 0) }))
		: [];
	// the own HELLO and tokens for a connection to `peer`: only those that may apply there, at
	// most 8 (SPEC 8.7, PLANUNG EL26)
	const tokensFor = (peer: PeerId) => heldFor(setup, peer);
	const features = () => BigInt(c.metadata) | (c.relay.guests ? FEATURE_GUESTS : 0n) | renewalFeatures(setup);
	const hello = (peer: PeerId) => ({ features: features(), tokenRefs: tokenRefsOf(tokensFor(peer)), manifestHash: service.manifestHash });
	// the own DHT (2.4), as soon as it runs; servers among the connected peers are start contacts
	let dht: NodeDht | undefined;
	// "verify": the contacts of the DHT show each other a token (2.3); `peek` and `dial` need the pool
	const join = createDhtJoin({
		authorizer: setup.authorizer,
		services: () => dhtServices(dht),
		peek: (peer) => poolPeek(mgr.pool, peer),
		dial: (node, signal) => dialCheck(node, signal),
	});
	let dialCheck = (_node: DhtNode, _signal: AbortSignal): Promise<RpcConn> => Promise.reject(new Error("not started"));
	const meet = (conn: RpcConn) => dht?.runs.forEach((r) => void dhtMeetConn(r, conn));
	// what the relay and the dialbacks count, so that the node can remove what is over (13.3)
	const guests = createGuestBook();
	const relayUsers = createGuestBook(RELAY_PEER_LIMITS);
	const dialbacks = createDialbacks();
	// renewals of the network key go from node to node (2.6); `watch` writes them down
	let watch: KeyWatch | undefined;
	noteRole(setup);
	const trust: KeyTrust = {
		setup,
		ownRoot: ownRootOf(setup),
		named: new Set([...(connect?.keep ?? []), ...Object.values(c.peers).flatMap(peerEntries)].map(keepPeer).concat(c.relay.use.flatMap((a) => relayBase(parseMultiaddr(a))?.relay ?? [])).map(toHex)),
		calls: () => [
			...[...service.handlers.values()].map((m) => ({ method: m.name, kind: m.kind ?? KIND.call, args: [] })),
			...Object.keys(c.forward).map((name) => ({ method: FORWARD_OPEN, kind: KIND.duplex, args: [name] })),
		],
	};
	// until the watch looks for the first time, it only closes: then it compares ring and file
	const written = () => (watch ? keysChanged(watch) : closeAll());
	const share = createKeyShare({ trust, conns: () => admin.conns.keys(), changed: written });
	// this node renews it itself (2.6): then everybody hears of it
	const renewer = createKeyRenew({
		trust,
		changed: () => {
			written();
			shareKeys(share);
		},
		...(opts.keyRenewPart === undefined ? {} : { part: opts.keyRenewPart }),
	});
	setup.onLost = (peer, reported) => deviceLost(renewer, peer, reported);
	setup.onAccepted = (conn) => void syncKeys(share, conn);
	setup.conns = () => admin.conns.keys();
	// asked again after the handshake: the node may have learned of it meanwhile
	const closeExcluded = (conn: RpcConn) => {
		if (conn.peer && isExcluded(setup.keys.ring, conn.peer)) closeRpc(conn);
	};
	const closeAll = () => {
		// who came here with somebody excluded now is a stranger again
		refreshKnownPeers(setup);
		for (const conn of admin.conns.keys()) closeExcluded(conn);
	};
	const punch = createPunch({ hs: setup.handshake, hello, tokens: tokensFor, conns: () => [...admin.conns.keys()] });
	const slot = createNodeSlot();
	const service = createService([
		// the own methods get the node with each call, as soon as it runs (SA1)
		...(opts.methods ?? []).map((m) => methodWithNode(m, slot)),
		...adminMethods(admin),
		...adminWriteMethods(setup, ADMIN_WRITE_IDS, { conns: () => [...admin.conns.keys()] }),
		...adminPrivacyMethods(setup, admin),
		...adminInviteMethods(setup, admin, ADMIN_INVITE_IDS, (p, a, s) => connectVia(p, a, s)),
		...load,
		...(c.relay.serve ? relayMethods({ guests: c.relay.guests, book: guests, peers: relayUsers }) : []),
		// port forwarding to the named targets (12.6), only if there are any
		...(Object.keys(c.forward).length > 0 ? forwardMethods(c.forward) : []),
		// reachability help and hole punching, each only if switched on (12.2, 12.4, Y2);
		// punching also needs a TCP address to listen on (P1)
		// a guest of the relay asks for its own address before it punches (RF2)
		...natMethods(setup.handshake, dialbacks)
			.filter((m) => (m.name === "node.nat.observed" ? c.nat.observe : c.nat.dialback))
			.map((m) => (c.relay.guests && m.name === "node.nat.observed" ? { ...m, guests: true } : m)),
		...(c.nat.punch && setup.listen.length > 0 ? punchMethods(punch) : []),
		...holdMethods(holds),
		keySyncMethod(share),
		...adminKeyMethods(renewer),
		...(c.dht.on ? dhtMethods(() => dht) : []),
		...(c.dht.on && c.dht.verify ? [dhtJoinMethod(join)] : []),
	]);
	// all connections of the node in one pool (VM1); dial is set below
	let find = (_peer: PeerId, _hints: Uint8Array[], _signal: AbortSignal, _how: DialHow): Promise<RpcConn> => Promise.reject(new Error("not started"));
	const now = opts.now ?? Date.now;
	// waiting times and limits: monotonic, so that setting the system clock back stretches nothing (CI13)
	const clock = opts.now ?? monotonicNow;
	const noToken = (peer: PeerId) => missingToken(setup, peer, now());
	const mgr = createManager(id.peerId, (peer, hints, signal, how) => find(peer, hints, signal, how), {
		...(opts.onPeer ? { onPeer: opts.onPeer } : {}),
		now: clock,
		random: opts.random ?? Math.random,
		seqOf: (peer) => getAddressRecord(setup.lookup.book, peer, now())?.record.seq,
		// "connect": false: no search, only the application's hints (VM19)
		search: connect !== undefined,
		noToken,
		// hole punching by itself over a relay (VM7): "nat" and "connect" both allow it
		...(c.nat.punch && connect?.punch ? { punch: (r: RpcConn, s: AbortSignal) => punchConn(punch, r, s) } : {}),
	});
	// the addresses of the tickets in node.json are hints of every connection to their peers:
	// first those of kept peers (12.1), then those of other nodes by name (11.4)
	for (const s of [...(connect?.keep ?? []), ...Object.keys(c.peers).sort().flatMap((name) => peerEntries(c.peers[name]!))]) managerTicket(mgr, keepPeer(s), keepHints(s));
	const names = new Map(Object.entries(c.peers).map(([name, x]) => [name, peerEntries(x).map(keepPeer)]));
	const named = (name: string) => {
		const peer = names.get(name);
		if (!peer) throw alligatorError("config", `no peer "${name}" under "peers" in node.json (alligator allow enters it)`);
		return peer;
	};
	admin.manager = mgr; // for admin.privacy.*
	// kept peers (VM18): `keep` in admin.peers, their state in admin.status
	admin.kept = (peer) => managerKept(mgr, peer);
	if (connect?.keep.length) admin.keep = () => managerKeepStatus(mgr).map((k) => ({ peer: peerIdText(k.peer), state: k.state, ...(k.retryInS !== undefined ? { retryInS: k.retryInS } : {}) }));
	// own dialing: concurrent attempts and attempts per target IP (VM17)
	const dialLimits = createDialLimits(c.limits.dials, c.limits.dialsPerIp, clock);
	// one gate for all listeners: limits per IP count TCP and WebSocket together (9.2);
	// own connections count for connections and connectionsPerPeer (VM17)
	const gate = createGate(setup.limits);
	// accepting an invitation uses the preferred connection to A, dialing only without one
	// (PLANUNG ZBB5): a new one of its own could be closed at once as a duplicate (SPEC 5.2)
	const connectVia = (peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal) => managerConnect(mgr, peer, { addrs, ...(signal ? { signal } : {}) });
	// waiting messages of own devices go out at the next contact (PLANUNG IG10)
	const syncSoon = () => void syncInvites(setup, admin.conns.keys()).catch(() => {});
	// direct connections for the network watch (VM14); set once it runs
	let netConn = (_c: RpcConn): void => {};
	const heard: Heard = {};
	const nodeCfg = {
		accept: { handshake: setup.handshake },
		heard: (peer: Uint8Array) => reachHeard(heard, peer),
		hello: {
			get features() {
				return features();
			},
			tokenRefs: [],
		},
		rpc: { ...setup.rpc, onHandlerError: opts.onHandlerError, checkOutput: opts.checkOutput, ...(opts.pingAfterMs !== undefined ? { pingAfterMs: opts.pingAfterMs } : {}) },
		limits: setup.limits,
		gate,
		onConn: (conn: RpcConn) => {
			trackConn(admin, conn, "in");
			presentLate(setup, conn);
			closeExcluded(conn);
			managerAdd(mgr, conn);
			netConn(conn);
			meetKeys(share, conn);
			syncSoon();
			tellChanged(setup, [conn]);
			meet(conn);
		},
		take: (socket: Socket) => punchTake(punch, socket),
	};
	const servers: Server[] = [];
	const stops: Array<() => void | Promise<void>> = [];
	// the DHTs stop later: until then running handlers may still look for other nodes
	const finders: Array<() => void | Promise<void>> = [];
	const close = async () => {
		// the forwardings at the router are deleted before close resolves (D7)
		const stopping = Promise.all(stops.splice(0).map((s) => s()));
		// stop listening, then close the open connections (server.close waits for them)
		const closing = Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
		// running calls of the application may finish (6.6, `limits.closeWaitS`)
		const left = await managerDrain(mgr, c.limits.closeWaitS * 1000);
		await Promise.all([closing, stopping, ...finders.splice(0).map((s) => s()), managerClose(mgr, left)]);
	};
	try {
		const local = configLocalPath(c.local, id.peerId, dirname(path));
		if (local) servers.push(await serveLocal(service, nodeCfg, local).catch((e: Error) => { throw localFault(local, e); }));
		const addresses: string[] = [];
		let first: AddressInfo | undefined; // first TCP listener, for mDNS
		for (const { host, port } of setup.listen) {
			const server = serveNode(service, nodeCfg);
			servers.push(server);
			addresses.push(await listen(server, host, port));
			const bound = server.address() as AddressInfo;
			first ??= bound;
			if (c.nat.punch) punch.listen.push({ host, port: bound.port });
		}
		// WebSocket (3.1): without http-path every path; TLS files relative to node.json
		const webSockets: string[] = [];
		const tlsFiles = c.ws.tls && { cert: resolve(dirname(path), c.ws.tls.cert), key: resolve(dirname(path), c.ws.tls.key) };
		for (const t of setup.wsListen) {
			const server = serveWs(service, nodeCfg, {
				...(t.path === "/" ? {} : { path: t.path }),
				origins: c.ws.origins,
				trustedProxies: c.ws.trustedProxies,
				...(t.tls && tlsFiles ? { tls: tlsFiles } : {}),
				...(opts.wsTimers ? { timers: opts.wsTimers } : {}),
			});
			servers.push(server);
			webSockets.push(`${t.tls ? "wss" : "ws"}://${await listen(server, t.address.host, t.address.port)}${t.path}`);
		}
		// reachability (12.2, E1–E5): only with connections, otherwise 0 bytes
		const base = [...setup.lookup.announce];
		admin.reach = { state: "unknown", addrs: base };
		const record: OwnRecord = { admin, lookup: setup.lookup, base, direct: base, fixed: !!c.announce, relays: c.relay.use.map(parseMultiaddr) };
		// only the TCP listeners: WebSocket listeners come last and are not mapped (WS.2)
		const all = servers.flatMap((s) => {
			const a = s.address(); // of the local transport a text
			return a && typeof a === "object" ? [{ host: a.address, port: a.port }] : [];
		});
		const bound = all.slice(0, all.length - webSockets.length);
		// where the UDP sockets are: with WebSocket, so that a node only on loopback stays there (ML13)
		const ips = all.map((a) => a.host);
		admin.listen = listenMultiaddrs(bound);
		// port mapping only for IPv4 (PLANUNG J4)
		const ports = [...new Set(bound.filter((a) => !a.host.includes(":")).map((a) => a.port))];
		const discovery: string[] = [];
		const adopt = (sc: SecureConn, idleMs?: number) => {
			const conn = serveRpc(sc, service, idleMs === undefined ? nodeCfg.rpc : { ...nodeCfg.rpc, idleTimeoutMs: idleMs });
			if (conn.peer) void conn.done.then(countOwnConn(gate, conn.peer));
			trackConn(admin, conn, "out");
			presentLate(setup, conn);
			closeExcluded(conn);
			managerAdd(mgr, conn);
			netConn(conn);
			// the manifest is needed anyway; the first message has gone out with `managerAdd` (VM21, 5.2)
			remoteManifest(conn).catch(() => {});
			meetKeys(share, conn);
			syncSoon();
			tellChanged(setup, [conn]);
			meet(conn);
			return conn;
		};
		// a check of the DHT: only this address, with attempts per IP of its own, so that contacts nobody
		// knows cannot use up those of the application; closed again soon if nobody else uses it
		const checkLimits = createDialLimits(DHT_CHECKS, c.limits.dialsPerIp, clock);
		// counters per IP go once they limit nothing any more (13.3); those of the gate go with its
		// listeners, those of the DHT with its service
		stops.push(startCounterSweep(() => {
			for (const d of [dialLimits, checkLimits]) sweepDialLimits(d);
			sweepInviteBrake(setup.inviteBrake);
			sweepGuests(guests);
			sweepGuests(relayUsers);
			sweepDialbacks(dialbacks);
			sweepPunch(punch);
			sweepBusyChecks(setup.authorizer);
		}));
		dialCheck = async (node, signal) => {
			const peer = node.peerId;
			const at = socketMultiaddr(ipText(node.ip), node.tcpPort!);
			if (!ownConnAllowed(gate, peer) || !takeDialIp(checkLimits, at)) throw alligatorError("limit", "connection limit reached");
			return adopt(await dialAttempt(at, { ...setup.handshake, remote: peer }, hello(peer), { tokensFor, proxy: setup.proxy })(signal), DHT_CHECK_IDLE_MS);
		};
		// own DHT (2.3, 2.4): with "dht": false no UDP socket
		const nodeDht = (dht = await startNodeDht(c, id, bound, () => admin.reach.state, {
			path,
			ips,
			announce: () => setup.lookup.announce,
			kNets: () => announceKeys(setup.keys, SWITCH_CLOCK_MS, SWITCH_AHEAD_MS),
			verify: { join: (node, signal) => dhtJoin(join, node, signal), version: () => setup.authorizer.version },
			...(opts.now ? { now: opts.now } : {}),
			...(opts.random ? { random: opts.random } : {}),
			...opts.dhtTest,
		}));
		const weakKey = () => isWeakAppKey(activeKey(setup.keys));
		if (nodeDht) {
			finders.push(() => closeNodeDht(nodeDht));
			admin.dht = nodeDht;
			admin.weakKey = weakKey;
			discovery.push("dht");
			nodeDht.started = (r) => {
				for (const conn of admin.conns.keys()) void dhtMeetConn(r, conn);
			};
			for (const conn of admin.conns.keys()) meet(conn);
		}
		// the port is the same under every key
		const run = nodeDht && activeDht(nodeDht);
		// Mainline DHT (2.5): with "mainline": false no UDP socket and no DNS question
		const mainline = await startNodeMainline(c, id, ips, {
			path,
			announce: () => setup.lookup.announce,
			kNets: () => announceKeys(setup.keys, 0, SWITCH_AHEAD_MS),
			weakKey,
			...(opts.now ? { now: opts.now } : {}),
			...(opts.random ? { random: opts.random } : {}),
			...opts.mainlineTest,
		});
		if (mainline) {
			finders.push(() => closeMainlineRun(mainline.run));
			admin.mainline = mainline;
			discovery.push("mainline");
		}
		// port mapping (12.2, D7): only with "portMapping"; for the DHT its UDP port too
		const udp = run && c.dht.mode !== "client" && (ports.length > 0 || bound.length === 0) ? [run.service.port] : [];
		const mapper = c.portMapping ? startPortMap(ports, udp) : undefined;
		if (mapper) stops.push(mapper.stop);
		const reachLoop = startReach({
			conns: () => [...admin.conns.keys()],
			base,
			listen: bound,
			extra: mapper?.mapped,
			heard,
			done: (r) => {
				// with announce in node.json the record stays as configured (E4, U6)
				record.direct = reachRecord(base, r);
				admin.reach = { state: r.state, addrs: admin.reach.addrs };
				publishRecord(record);
			},
		});
		stops.push(reachLoop.stop);
		// relays (12.3, PLANUNG U1–U6): a reservation at each, not while public
		admin.relays = c.relay.use.map((address) => ({ address, reserved: false }));
		let mdnsPort: number | undefined;
		if (c.mdns.answer && first) {
			const at = first;
			const m = await serveMdns({ kNets: () => announceKeys(setup.keys, SWITCH_CLOCK_MS, SWITCH_CLOCK_MS), peer: id.peerId, tcpPort: at.port, ips: () => localIps(at.address), now: setup.keys.now, ...(opts.mdnsTest?.bind ? { bind: opts.mdnsTest.bind } : {}) });
			stops.push(() => m.close());
			discovery.push("mdns");
			mdnsPort = m.port;
		}
		let pkarrPublish: (() => Promise<void>) | undefined;
		let pkarrError: string | undefined;
		if (c.pkarr.length > 0) {
			const publish = (pkarrPublish = async () => {
				// before a switch also under the new key, so that the node is found there at once (2.6)
				const entries = announceKeys(setup.keys, 0, SWITCH_AHEAD_MS).map((kNet) => createPkarr(id, kNet, setup.lookup.announce, now() * 1000, crypto.getRandomValues(new Uint8Array(12))));
				await handToRelays(c.pkarr, entries, setup.proxy);
			});
			// a relay that does not answer is no reason not to start: the others have the entry, and the node tries again
			const loop = startPkarrLoop(publish);
			pkarrError = await loop.first;
			stops.push(loop.stop);
			discovery.push("pkarr");
		}
		// a newer renewals.key, the time of a switch, excluded peers (2.6)
		watch = startKeyWatch({
			keys: setup.keys,
			file: resolve(dirname(path), RENEWALS_FILE),
			changed: closeAll,
			read: () => shareKeys(share),
			duty: () => {
				void heldWatchTick(held).catch(() => {});
				return keyDuty(renewer);
			},
			names: () => void pkarrPublish?.().catch(() => {}),
			firm: () => firmIds(trust),
			...(opts.keyTickMs ? { tickMs: opts.keyTickMs } : {}),
		});
		const watching = watch;
		stops.push(() => stopKeyWatch(watching));
		const relay = (base: Uint8Array, r: PeerId, s: AbortSignal) => managerRelay(mgr, [base], r, s);
		const dial = async (peer: PeerId, addrs: Uint8Array[], signal?: AbortSignal) => {
			const sc = await connectAddrsWith(addrs, { ...setup.handshake, remote: peer }, hello(peer), { tokensFor, relay, proxy: setup.proxy, ...(signal ? { signal } : {}) });
			return adopt(sc);
		};
		// finding addresses (VM3–VM5): sources by node.json, then the race with supply
		const kNet = () => netKey(activeKey(setup.keys));
		const quiet = new Map<string, number>();
		const relayPeers = c.relay.use.flatMap((a) => relayBase(parseMultiaddr(a))?.relay ?? []).map(toHex);
		const foreign = opts.dialLoopback ? (a: Uint8Array[]) => a.filter((x) => !["unspecified", "multicast", "local"].includes(addrScope(x))) : dialableForeignAddrs;
		// $lookup at connected peers: relays first, then by age of the connection (VM4)
		const lookupConns = (peer: PeerId) => {
			const seen = new Set<string>([toHex(peer)]);
			const peers: RpcConn[] = [];
			for (const r of admin.conns.values()) {
				const k = toHex(r.peer);
				const best = !seen.has(k) && poolPeek(mgr.pool, r.peer);
				if (!best || localConn(best)) continue;
				seen.add(k);
				peers.push(best);
			}
			const isRelay = (x: RpcConn) => relayPeers.includes(toHex(x.peer!));
			return [...peers.filter(isRelay), ...peers.filter((x) => !isRelay(x))];
		};
		find = async (peer, hints, signal, how) => {
			const sources = how.search
				? addrSources({
						book: setup.lookup.book,
						now,
						foreign,
						...(c.mdns.ask ? { mdns: { kNet, quiet, ...(opts.mdnsTest?.to ? { to: opts.mdnsTest.to } : {}), ...(opts.mdnsTest?.timeoutMs ? { timeoutMs: opts.mdnsTest.timeoutMs } : {}) } } : {}),
						...(connect?.pkarr && c.pkarr.length > 0 ? { pkarr: { relays: c.pkarr, kNets: () => searchKeys(setup.keys, OLDER_KEYS_TRIED), proxy: setup.proxy } } : {}),
						...(connect?.pkarr && mainline ? { mainline: (p, o) => mainlineLookup(mainline.run.service, kNet(), p, o) } : {}),
						...(connect?.lookup ? { lookup: lookupConns(peer) } : {}),
						...(nodeDht ? { dht: (p, o) => dhtLookup(activeDht(nodeDht).service, p, o) } : {}),
					})
				: [];
			const relayHoldMs = how.search && c.mdns.ask && mdnsAsks(quiet, peer, now()) ? RELAY_AFTER_MDNS_MS : 0;
			// own connections count for connections and connectionsPerPeer: none dialed beyond (VM17)
			if (!ownConnAllowed(gate, peer)) throw alligatorError("limit", "connection limit reached");
			const cfg = { ...setup.handshake, remote: peer };
			const dopts = { tokensFor, relay, proxy: setup.proxy };
			const attempt = async (a: Uint8Array, s: AbortSignal) => {
				const viaRelay = relayBase(a) !== undefined;
				// a relay attempt counts once: its dial to the relay takes no place of its own
				const release = how.slot ? await acquireDial(dialLimits, s, how.waive) : () => {};
				try {
					// over a relay the dial to the relay itself counts its IP
					if (!viaRelay && !takeDialIp(dialLimits, a)) throw alligatorError("limit", "too many attempts to this IP in the last minute");
					return await dialAttempt(a, cfg, hello(peer), dopts)(s);
				} finally {
					release();
				}
			};
			// a direct attempt that succeeds after a relay path won is taken as well (VM6a)
			const sc = await raceFound(peer, { hints, ...(how.join ? { join: how.join } : {}), sources, attempt, relayHoldMs, openRelay: (r) => poolPeek(mgr.pool, r) !== undefined, signal, late: (x) => void adopt(x) });
			return adopt(sc);
		};
		// the connection to the relay from the manager (4f.5), like dialing over it (VM6c);
		// started once `find` is set
		let relayLoops: RelayLoops | undefined;
		if (record.relays.length) {
			relayLoops = startRelays({
				record,
				server: serveNode(service, nodeCfg),
				connect: (bases, r, s) => managerRelay(mgr, bases, r, s),
				...(opts.random ? { random: opts.random } : {}),
			});
			stops.push(relayLoops.stop);
		}
		// hole punching (12.4, X5): B serves its new connections like incoming ones
		const punchServer = serveNode(service, nodeCfg);
		punch.serve = (s) => punchServer.emit("connection", s);
		punch.adopt = adopt;
		const holePunch = (relayed: RpcConn, signal?: AbortSignal) => punchConn(punch, relayed, signal);
		const reach = () => admin.reach.state;
		const acceptInvite = (text: string, o?: InviteAcceptOptions) => acceptInviteWith({ dial: connectVia, setup }, text, o);
		const attempts = new Map<string, number>();
		const renewInvites = (nowMs?: number) => renewHeldInvites(setup, admin.conns.keys(), attempts, nowMs);
		const renewTimer = setInterval(() => {
			void renewInvites().catch(() => {});
			syncSoon();
			keySweep(share);
		}, INVITE_RENEW_CHECK_MS);
		renewTimer.unref();
		stops.push(() => clearInterval(renewTimer));
		const syncNow = () => syncInvites(setup, admin.conns.keys());
		// network change (VM14): interfaces every 5 s, without traffic; what is off stays quiet
		const net = startNetWatch(
			{ mgr, lookup: setup.lookup, admin, now, reach: reachLoop, ...(pkarrPublish ? { pkarr: pkarrPublish } : {}), ...(mdnsPort !== undefined ? { mdns: true } : {}), ...(c.mdns.ask ? { mdnsQuiet: quiet } : {}), ...(relayLoops ? { relays: relayLoops } : {}) },
			{ clock, ...(opts.interfaces ? { interfaces: opts.interfaces } : {}), ...(opts.ownAddr ? { ownAddr: opts.ownAddr } : {}), ...(opts.netTickMs ? { tickMs: opts.netTickMs } : {}), ...(opts.onNetChange ? { onChange: opts.onNetChange } : {}) },
		);
		netConn = net.conn;
		for (const conn of poolAll(mgr.pool)) net.conn(conn); // open before the watch (NW6)
		stops.push(net.stop);
		// kept peers (VM9): set up now and held
		for (const k of connect?.keep ?? []) managerKeep(mgr, keepPeer(k));
		const connectTo = (peer: PeerId, o?: ConnectOptions) => managerConnect(mgr, peer, o);
		const call = (peer: PeerId, name: string, args: Value[] = [], o?: ConnectOptions) => managerCall(mgr, peer, name, args, o);
		const conns = (peer: PeerId) => poolConns(mgr.pool, peer);
		const addRecord = (rec: Uint8Array) => {
			const r = putAddressRecord(setup.lookup.book, rec, now());
			return r.result;
		};
		const lookupDht = async (peer: PeerId) => {
			if (!nodeDht) throw alligatorError("config", '"dht" is off in node.json');
			return dhtLookup(activeDht(nodeDht).service, peer);
		};
		const statusDht = () => (nodeDht ? dhtRunStatus(activeDht(nodeDht)) : null);
		const lookupMainline = async (peer: PeerId) => {
			if (!mainline) throw alligatorError("config", '"mainline" is off in node.json');
			return mainlineLookup(mainline.run.service, kNet(), peer);
		};
		const statusMainline = () => (mainline ? mainlineStatus(mainline) : null);
		const node: RunningNode = { addRecord, dhtLookup: lookupDht, dhtStatus: statusDht, mainlineLookup: lookupMainline, mainlineStatus: statusMainline, peerId: id.peerId, peer: peerIdText(id.peerId), newKey: loaded.newKey, seedReadable: loaded.seedReadable, addresses, webSockets, local, discovery, ...(pkarrError !== undefined ? { pkarrError } : {}), ...(mdnsPort !== undefined ? { mdnsPort } : {}), ...(run ? { dhtPort: run.service.port } : {}), ...(run?.service.portTaken !== undefined ? { dhtPortTaken: run.service.portTaken } : {}), close, dial, holePunch, reach, acceptInvite, renewInvites, syncInvites: syncNow, connect: connectTo, call, named, noToken, conns };
		void heldWatchTick(held).catch(() => {});
		slot.set(node);
		return node;
	} catch (e) {
		await close();
		slot.set(undefined);
		throw e;
	}
}
