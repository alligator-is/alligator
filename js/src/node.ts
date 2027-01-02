/**
 * Node from `node.json` (PLANUNG 3b.0, SPEC 11.4): a checked configuration yields
 * identity, handshake, limits and the call layer with access, revocations and
 * audit log. The stores live next to `node.json`: `tokens/`, `revocations/`, `audit/` and
 * `held/` (the node's own tokens as holder, 11.1 `admin.tokens.*`).
 *
 * Same in Go (`NodeFromConfig`) and Rust (`node_from_config`).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundleFromValue, bundleValue, createAccess, createTokenStore } from "./access.ts";
import { createAuditLog, startAuditTimer } from "./audit.ts";
import { addOwnRoot, addRoot, type Authorizer, createAuthorizer, revokeBy, rootPqKeyOf, setRootPqKey, setRootScope, tokenRef, type TokenBundle } from "./authorizer.ts";
import { tokenHolders } from "./biscuit.ts";
import { equalBytes, fromHex, toHex } from "./bytes.ts";
import { keepPeer, peerEntries } from "./config-check.ts";
import { decodeValue, encodeValue } from "./cbor.ts";
import { type AccessFact, type InviteConfig, isWsListen, listenHostPort, type LoadedNode } from "./config.ts";
import { createInviteBrake, createInviteHook, createInviteWaiting, heldFor, type InviteBrake, type InviteWaiting, loadInviteRoot, refreshChanged, refreshKnownPeers } from "./invites.ts";
import { createManifestCache } from "./manifest.ts";
import { parseRootIdText, type Root, rootIdText } from "./roots.ts";
import { createIdentity, type Identity, parsePeerIdText, type PeerId, peerIdText } from "./identity.ts";
import type { Limits } from "./limits.ts";
import { networkKeys, type NodeKeys } from "./node-keys.ts";
import type { HandshakeConfig } from "./noise.ts";
import { createRevocationStore, loadRootPqKeys, storedRevocations } from "./revocations.ts";
import type { RpcConfig, RpcConn } from "./rpc.ts";
import { createAddressBook } from "./addrrecord.ts";
import { type KeyTodo, loadKeyTodo } from "./key-todo.ts";
import { createLookup, publishableAddrs, type Lookup } from "./lookup.ts";
import { parseMultiaddr, webSocketTarget, type WsTarget } from "./multiaddr.ts";
import type { ProxySetting } from "./proxy.ts";

/** Everything `serveNode` and `listen` need for a node from `node.json`. */
export type NodeSetup = {
	identity: Identity;
	handshake: HandshakeConfig;
	/** The keys of the network and the clock they go by (2.6); the handshake uses the same. */
	keys: NodeKeys;
	/** Limits for the listener (9.2). */
	limits: Limits;
	/** Call layer: access, revocations, audit log and per-connection limits. */
	rpc: RpcConfig;
	/** TCP addresses from `listen` as host and port. */
	listen: Array<{ host: string; port: number }>;
	/** WebSocket addresses from `listen` (3.1). */
	wsListen: WsTarget[];
	/** `proxy` from node.json for the node's own dials (3.1). */
	proxy: ProxySetting;
	/** Root IDs: those from `roots` and the own root (8.1). */
	roots: Uint8Array[];
	/** For the admin API (11.1): path of node.json, authorizer, local group rights. */
	path: string;
	authorizer: Authorizer;
	access: AccessFact[];
	/** Own tokens as holder (`held/`); the same list as `rpc.tokens`. */
	held: TokenBundle[];
	/** Own record and record store for `$lookup` (SPEC 2, 7.1); the same as `rpc.lookup`. */
	lookup: Lookup;
	/** `invite` from node.json and the invitation root (EL2, EL4); both null without invite. */
	invite: InviteConfig | null;
	inviteRoot: Root | null;
	/** `renewals.todo`: is this node a guest in the network, and whom it excludes (2.6). */
	keyTodo: KeyTodo;
	/** Of a running node: an own device is lost, `reported` here or by another one; true if there is a new network key now (2.6). */
	onLost?: (peer: Uint8Array, reported: boolean) => boolean;
	/** Of a running node: it has accepted an invitation over this connection, and asks there for the network key (2.6). */
	onAccepted?: (conn: RpcConn) => void;
	/** Of a running node: its open connections. */
	conns?: () => Iterable<RpcConn>;
	/** Redemptions waiting for confirmation (EL14); the hook and the admin API share them. */
	inviteWaiting: InviteWaiting;
	/** Brake of `$invite` (EL11); a running node removes from it what is over (13.3). */
	inviteBrake: InviteBrake;
};

/** Folder of the own tokens next to node.json. */
export function heldDir(path: string): string {
	return join(dirname(path), "held");
}

/** Reads `held/`: one file per token, name = token-ref (hex), content as in `tokens/`. */
export function loadHeld(dir: string): TokenBundle[] {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return readdirSync(dir)
		.filter((f) => HELD_NAME.test(f))
		.sort()
		.flatMap((f) => readHeld(dir, f) ?? []);
}

/** Name of a token in `held/`: its token-ref (hex). */
export const HELD_NAME = /^[0-9a-f]{32}$/;

/** One token of `held/`; undefined if the file is broken or not the token of its name. */
export function readHeld(dir: string, name: string): TokenBundle | undefined {
	try {
		const b = bundleFromValue(decodeValue(readFileSync(join(dir, name))));
		return b && toHex(tokenRef(b.token)) === name ? b : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Is `peer` the holder of the token? The instances of a service get the same folder `held/` with a
 * token for each of them (PLANUNG SA5): a node takes only its own.
 */
export function isHolder(b: TokenBundle, peer: PeerId): boolean {
	try {
		return tokenHolders(b.token).some((h) => equalBytes(h, peer));
	} catch {
		return false;
	}
}

/** Stores an own token in `held/<token-ref>` (atomically via a temporary file). */
export function saveHeld(dir: string, b: TokenBundle): void {
	mkdirSync(dir, { recursive: true }); // like Rust and Go: the folder may not exist yet
	const file = join(dir, toHex(tokenRef(b.token)));
	writeFileSync(file + ".tmp", encodeValue(bundleValue(b)), { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

/** Removes an own token from `held/` together with its companion files `.root` and `.from`. */
export function removeHeld(dir: string, ref: Uint8Array): void {
	rmSync(join(dir, toHex(ref)), { force: true });
	rmSync(join(dir, `${toHex(ref)}.root`), { force: true });
	rmSync(join(dir, `${toHex(ref)}.from`), { force: true });
}

/** Root ID from `held/<token-ref>.root`, if there is one and it is valid. */
export function loadHeldRoot(dir: string, ref: Uint8Array): Uint8Array | undefined {
	try {
		return parseRootIdText(readFileSync(join(dir, `${toHex(ref)}.root`), "utf8").trim());
	} catch {
		return undefined;
	}
}

/**
 * Content of `held/<token-ref>.from` (PLANUNG IR5, IG9): the node that issued the token
 * through an invitation, when it came, the other own devices of that node (EL23) and those of
 * them reported lost (EL25). `key`: through this invitation the node came into the network, so it
 * follows that node when the `appKey` is renewed (2.6). `inviter`: who invited, if another of its
 * devices has renewed the token since. `back`: a counter-token, given by `peer` for the own
 * invitation with this ID (PLANUNG IW3); then `peer` is no inviting node.
 */
export type HeldFrom = {
	peer: Uint8Array;
	at: number;
	devices?: Uint8Array[];
	lost?: Uint8Array[];
	key?: boolean;
	guest?: boolean;
	settled?: boolean;
	inviter?: Uint8Array;
	back?: string;
};

/**
 * Companion file `held/<token-ref>.from`: a line `<peer-id> <unix-s>`, then optionally
 * `devices <peer-id>…`, `lost <peer-id>…`, `key`, `guest`, `settled`, `inviter <peer-id>` and
 * `back <id>`, each with a line end; B renews the token there (EL17, EL24). `key`: B follows this node
 * for the key of the network; `guest`: B came into the network as a guest through it; `settled`: what B
 * is for the key is written down since this file was written (2.6), a file without it is from before 0.163.
 */
export function saveHeldFrom(dir: string, ref: Uint8Array, from: HeldFrom): void {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${toHex(ref)}.from`);
	let text = `${peerIdText(from.peer)} ${from.at}\n`;
	if (from.devices?.length) text += `devices ${from.devices.map(peerIdText).join(" ")}\n`;
	if (from.lost?.length) text += `lost ${from.lost.map(peerIdText).join(" ")}\n`;
	if (from.key) text += "key\n";
	if (from.guest) text += "guest\n";
	if (from.settled) text += "settled\n";
	if (from.inviter) text += `inviter ${peerIdText(from.inviter)}\n`;
	if (from.back) text += `back ${from.back}\n`;
	writeFileSync(file + ".tmp", text, { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

/** Reads `held/<token-ref>.from`; `undefined` if it is missing or broken. */
export function loadHeldFrom(dir: string, ref: Uint8Array): HeldFrom | undefined {
	try {
		const lines = readFileSync(join(dir, `${toHex(ref)}.from`), "utf8").split("\n").filter((l) => l !== "");
		const m = /^(\S+) (\d+)$/.exec(lines[0] ?? "");
		if (!m) return undefined;
		const from: HeldFrom = { peer: parsePeerIdText(m[1]!), at: Number(m[2]) };
		for (const l of lines.slice(1)) {
			const [k, ...ps] = l.split(" ");
			if (k === "devices") from.devices = ps.map(parsePeerIdText);
			else if (k === "lost") from.lost = ps.map(parsePeerIdText);
			else if (k === "key") from.key = true;
			else if (k === "guest") from.guest = true;
			else if (k === "settled") from.settled = true;
			else if (k === "inviter") from.inviter = parsePeerIdText(ps[0] ?? "");
			else if (k === "back") from.back = ps[0] ?? "";
		}
		return from;
	} catch {
		return undefined;
	}
}

/**
 * Companion file `held/<token-ref>.root` with the root ID in text form (11.2): the token
 * belongs to a root this node does not trust, e.g. the invitation root of another node (EL16).
 */
export function saveHeldRoot(dir: string, ref: Uint8Array, rootId: Uint8Array): void {
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${toHex(ref)}.root`);
	writeFileSync(file + ".tmp", rootIdText(rootId) + "\n", { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

/**
 * Builds a node from `node.json`. The own key is always a root (8.1); known
 * revocations from `revocations/` go into the authorizer before the first call.
 */
export async function nodeFromConfig(n: LoadedNode, now: () => number = Date.now): Promise<NodeSetup> {
	const c = n.config;
	const l = c.limits;
	const dir = dirname(n.path);
	const identity = createIdentity(n.seed, c.profile);
	// not the own peer ID in connect.keep (PLANUNG VM9) or peers; the checker alone does not know it
	const isOwn = (k: string) => toHex(keepPeer(k)) === toHex(identity.peerId);
	const kept = c.connect ? c.connect.keep.findIndex(isOwn) : -1;
	if (kept >= 0) throw new Error(`connect.keep[${kept}]: the own peer ID (format)`);
	const named = Object.keys(c.peers).sort().find((k) => peerEntries(c.peers[k]!).some(isOwn));
	if (named !== undefined) throw new Error(`peers.${named}: the own peer ID (format)`);
	const authorizer = await createAuthorizer({
		profile: c.profile,
		node: identity.peerId,
		roots: n.roots,
		access: n.access,
		adminRemote: c.adminRemote,
		limits: { facts: l.datalogFacts, iterations: l.datalogIterations, timeMs: l.datalogTimeMs, tokenSize: l.tokenSize, tokenBlocks: l.tokenBlocks, tokensPerPeer: l.tokensPerPeer },
	});
	const own = addOwnRoot(authorizer, n.seed);
	const roots = [...n.roots, own];
	// Scopes of restricted roots (PLANUNG BR1); the own key stays unrestricted (BR7).
	for (const x of n.scopes) if (toHex(x.id) !== toHex(own)) setRootScope(authorizer, x.id, x.scope);
	// Invitation root (EL2): implicitly trusted, but only with rights over the groups of
	// invite.groups, no direct rights (PLANUNG ZB1, SPEC 8.12).
	let inviteRoot: Root | null = null;
	if (c.invite) {
		inviteRoot = loadInviteRoot(dir, c.profile);
		if (!addRoot(authorizer, inviteRoot.rootId, inviteRoot.mldsa?.publicKey)) throw new Error("invitation root does not match the profile");
		setRootScope(authorizer, inviteRoot.rootId, { prefixes: [], groups: c.invite.groups });
		roots.push(inviteRoot.rootId);
	}
	// ML-DSA keys from roots/<root-id>.pq (11.4), before the store checks the revocations:
	// otherwise stored pq revocations would be dropped at startup.
	const keysDir = join(dir, "roots");
	for (const [id, k] of loadRootPqKeys(keysDir, n.roots)) setRootPqKey(authorizer, fromHex(id), k);
	// The store loads only files of known roots, hence only after the own root.
	const store = createRevocationStore(
		roots.map((rootId) => ({ rootId, rootPqKey: rootPqKeyOf(authorizer, rootId) })),
		{ dir: join(dir, "revocations") },
	);
	store.keysDir = keysDir;
	revokeBy(authorizer, storedRevocations(store));
	const held = loadHeld(heldDir(n.path)).filter((b) => isHolder(b, identity.peerId));
	const access = createAccess(authorizer, { mode: c.mode, store: createTokenStore(join(dir, "tokens")), admissionMs: l.admissionS * 1000, trustGroupsFrom: c.trustGroupsFrom?.map(parseRootIdText) ?? null });
	const audit = createAuditLog({ dir: join(dir, "audit"), ...c.log });
	startAuditTimer(audit); // retention daily even without new entries (13.3)
	// Own record: addresses from announce, otherwise the public ones from listen (SPEC 2, 11.4)
	const announce = c.announce ? c.announce.map(parseMultiaddr) : publishableAddrs(c.listen.map(parseMultiaddr));
	const lookup = createLookup(identity, createAddressBook(), announce);
	const keys: NodeKeys = { ring: n.ring, now };
	const setup: NodeSetup = {
		identity,
		handshake: { profile: c.profile, appKey: c.appKey, net: networkKeys(keys), seed: n.seed },
		keys,
		limits: { total: l.connections, perPeer: l.connectionsPerPeer, perIp: l.connectionsPerIp, handshakes: l.handshakes, handshakeRate: l.handshakeRate, keyFetchesPerIp: l.keyFetchesPerIp },
		rpc: {
			access,
			revocations: store,
			audit,
			lookup,
			maxInbound: l.inboundCalls,
			maxBufferedBytes: l.bufferedBytes,
			idleTimeoutMs: l.idleTimeoutS * 1000,
			handlerTimeoutMs: l.handlerTimeoutS * 1000,
			tokens: held,
			cache: createManifestCache(), // one for all connections (7)
		},
		listen: c.listen.filter((x) => !isWsListen(x)).map(listenHostPort),
		wsListen: c.listen.filter(isWsListen).map((x) => webSocketTarget(parseMultiaddr(x))),
		proxy: c.proxy,
		roots,
		path: n.path,
		authorizer,
		access: [...n.access],
		held,
		lookup,
		invite: c.invite,
		inviteRoot,
		keyTodo: loadKeyTodo(dir),
		inviteWaiting: createInviteWaiting(),
		inviteBrake: createInviteBrake(),
	};
	// $invite only on nodes with invite (PLANUNG EL9)
	if (c.invite && inviteRoot) setup.rpc.invite = createInviteHook(setup);
	// per connection only the own tokens that may apply there, at most 8 (8.7, PLANUNG EL26)
	setup.rpc.tokensFor = (peer) => heldFor(setup, peer);
	refreshKnownPeers(setup);
	refreshChanged(setup);
	return setup;
}

/**
 * Keeps an own token of a foreign root in `held/` with `.root` (EL16), with `from` also
 * `.from` (IR5); returns its ref.
 */
export function keepForeignToken(n: NodeSetup, rootId: Uint8Array, b: TokenBundle, from?: HeldFrom): Uint8Array {
	const ref = tokenRef(b.token);
	const dir = heldDir(n.path);
	// first what belongs to it: a node that reads the folder meanwhile shows it to nobody else (SA2)
	saveHeldRoot(dir, ref, rootId);
	if (from) saveHeldFrom(dir, ref, from);
	if (!n.held.some((x) => equalBytes(tokenRef(x.token), ref))) {
		saveHeld(dir, b);
		n.held.push(b);
	}
	return ref;
}
