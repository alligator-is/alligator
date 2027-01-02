/**
 * Admin API, reading part (SPEC 11.1, PLANUNG 3b.1): `admin.status`, `admin.peers` and
 * `admin.log`. Ordinary application methods; who may call them is decided by the
 * authorizer (e.g. `right_prefix("admin.")`).
 *
 *   const admin = createAdmin({ peerId, profile, level: 1, audit });
 *   const service = createService([...methods, ...adminMethods(admin)]);
 *   serveNode(service, { …, onConn: (c) => trackConn(admin, c, "in") });
 */
import { dhtRunStatus } from "./dht-run.ts";
import { activeDht, type NodeDht } from "./dht-switch.ts";
import { mainlineStatus, type NodeMainline } from "./mainline-node.ts";
import { isRelayed } from "./relay.ts";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hwValue } from "./balance.ts";
import { canonicalIp, type AuditEntry, auditEntryValue, type AuditLog, readAuditDay, watchAudit } from "./audit.ts";
import { addRoot, checkForeignToken, checkToken, clearGroupCache, removeRoot, revokeBy, setAccess, setRootScope, tokenRef, type TokenBundle } from "./authorizer.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import { isInt, isUint, type Value } from "./cbor.ts";
import { type AccessFact, accessCode, checkNodeConfig, checkRootScope, type ConfigIssue, MAX_SCOPE_DAYS, type NodeConfigFile, rootEntryId, rootEntryScope, type RootScope } from "./config.ts";
import { heldDir, keepForeignToken, type NodeSetup, removeHeld, saveHeld } from "./node.ts";
import { addRevocation, addRevocationRoot, removeRevocationRoot } from "./revocations.ts";
import { NAME_PATTERN, parseRootIdText, parseTokenText, rootIdText } from "./roots.ts";
import { INVITE_EXPIRES_S, INVITE_VALID_S, MAX_INVITE_GROUPS, MAX_INVITE_LABEL, MAX_INVITE_USES } from "./invite.ts";
import type { Profile } from "./identity.ts";
import { KIND } from "./manifest.ts";
import type { Manager } from "./connmgr.ts";
import { multiaddrText } from "./multiaddr.ts";
import { type TransportName, transportOf } from "./pool.ts";
import { callError, openCalls, type RpcConn, type ServiceMethod } from "./rpc.ts";
import { presentHeld, type TokenEnd } from "./held-watch.ts";
import { auditConn } from "./rpc-access.ts";

/** Protocol version that `admin.status` reports. */
export const ADMIN_VERSION = "alligator/2";
/** IDs of the three methods if the caller chooses no others. */
export const ADMIN_IDS = { status: 40, peers: 41, log: 42 } as const;
/** A live stream may lag behind by at most this many items, otherwise it ends with 429. */
export const ADMIN_LIVE_BACKLOG = 1024;

/**
 * A connection in `admin.peers`: the connection, the peer ID, its address (`ip:port`,
 * `local` or `relay`), since when it is open (Unix time in ms), the direction and whether
 * the peer is in `connect.keep` (PLANUNG VM18).
 */
export type PeerRecord = { conn: RpcConn; peer: Uint8Array; address: string; transport: TransportName; since: number; direction: "in" | "out"; keep: boolean };

/**
 * What the admin API knows about the node: peer ID, profile, metadata level (SPEC 5.3),
 * start time, audit log, open connections, live streams of `admin.peers`, reachability,
 * relays and groups.
 */
export type AdminState = {
	peerId: Uint8Array;
	profile: Profile;
	level: number;
	started: number;
	now: () => number;
	audit?: AuditLog;
	/** connections in the order in which they were added */
	conns: Map<RpcConn, PeerRecord>;
	/** live streams of admin.peers: new connection or end (`end`) */
	watchers: Set<(r: PeerRecord, end?: number) => void>;
	/** reachability (12.2, E5) and the addresses of the own record */
	reach: { state: string; addrs: Uint8Array[] };
	/** the bound TCP addresses without 0.0.0.0 and ::, for invitations (PLANUNG BA8) */
	listen: Uint8Array[];
	/** relays from `"relay": {"use"}` and whether the reservation holds (PLANUNG U8) */
	relays: { address: string; reserved: boolean }[];
	/** Groups of the own tokens, valid against the own roots (PLANUNG 4e.6); in admin.status. */
	groups?: () => string[];
	/** Own tokens that end soon or have ended (PLANUNG SA2). */
	tokensEnd?: () => TokenEnd[];
	/** Is the peer in `connect.keep` (PLANUNG VM18, `keep` in admin.peers)? */
	kept?: (peer: Uint8Array) => boolean;
	/** The own DHT, only with `"dht"` on (PLANUNG DH19). */
	dht?: NodeDht;
	/** The `appKey` that applies is short enough to guess (`isWeakAppKey`), in admin.status next to the DHT (PLANUNG AK8). */
	weakKey?: () => boolean;
	/** The Mainline DHT, only with `"mainline"` on (DH24). */
	mainline?: NodeMainline;
	/** The connection manager of a running node: its failed attempts per peer (13.4). */
	manager?: Manager;
	/** The kept peers and their state, only with `connect.keep` (VM18, in admin.status). */
	keep?: () => Array<{ peer: string; state: string; retryInS?: number }>;
};

/**
 * Creates the admin state for the node with its peer ID, profile, metadata level (5.3)
 * and optional audit log; uptime counts from now. Reachability starts as `unknown`,
 * without connections or relays.
 */
export function createAdmin(o: { peerId: Uint8Array; profile: Profile; level: number; audit?: AuditLog; now?: () => number }): AdminState {
	const now = o.now ?? Date.now;
	return { peerId: o.peerId, profile: o.profile, level: o.level, started: now(), now, audit: o.audit, conns: new Map(), watchers: new Set(), reach: { state: "unknown", addrs: [] }, listen: [], relays: [] };
}

/** Address `ip:port` (IPv6 in brackets), IP in the form from 9.3; without a port (unknown
 * behind a WebSocket proxy, SPEC 3.1) only the IP, as in Go and Rust. */
export function addressText(ip: string, port?: number): string {
	const a = canonicalIp(ip) ?? ip;
	if (!port) return a;
	return a.includes(":") ? `[${a}]:${port}` : `${a}:${port}`;
}

/** Adds an established connection to `admin.peers`; it drops out when closed. */
export function trackConn(s: AdminState, c: RpcConn, direction: "in" | "out"): void {
	if (!c.peer || c.closed) return;
	const socket = c.sc.socket;
	// Local transport (named pipe, Unix socket) and relayed connections (U5) have no IP address
	const address = isRelayed(socket) ? "relay" : socket.remoteAddress === undefined ? "local" : addressText(socket.remoteAddress, socket.remotePort);
	const r: PeerRecord = { conn: c, peer: c.peer, address, transport: transportOf(c), since: s.now(), direction, keep: s.kept?.(c.peer) ?? false };
	s.conns.set(c, r);
	for (const f of s.watchers) f(r);
	void c.done.then(() => {
		if (!s.conns.delete(c)) return;
		const end = s.now();
		for (const f of s.watchers) f(r, end);
	});
}

/** Multiaddrs in text form; one that cannot be read is left out. */
export function addrTexts(addrs: Uint8Array[]): string[] {
	return addrs.flatMap((a) => {
		try {
			return [multiaddrText(a)];
		} catch {
			return [];
		}
	});
}

/** Result of admin.status. */
export function adminStatus(s: AdminState): Value {
	const relays: { [key: string]: Value } = s.relays.length ? { relays: s.relays.map((r) => ({ address: r.address, reserved: r.reserved })) } : {};
	return {
		...relays,
		version: ADMIN_VERSION,
		profile: s.profile,
		"metadata-level": s.level,
		"peer-id": s.peerId,
		"uptime-s": Math.floor((s.now() - s.started) / 1000),
		connections: s.conns.size,
		reach: s.reach.state,
		addresses: addrTexts(s.reach.addrs),
		...(s.groups ? { groups: s.groups() } : {}),
		...(s.tokensEnd ? { "tokens-end": s.tokensEnd().map(({ ref, until, peer }) => ({ ref, until, ...(peer ? { "peer-id": peer } : {}) })) } : {}),
		...(s.keep ? { keep: s.keep() } : {}),
		...(s.dht ? { dht: { ...dhtRunStatus(activeDht(s.dht)), "weak-key": s.weakKey?.() ?? false } } : {}),
		...(s.mainline ? { mainline: mainlineValue(s.mainline) } : {}),
	};
}

/** `mainline-status` (Appendix C). */
function mainlineValue(m: NodeMainline): Value {
	const { weakKey, tooLarge, ...rest } = mainlineStatus(m);
	return { ...rest, "weak-key": weakKey, "too-large": tooLarge };
}

/** Item of admin.peers; `end` only in the live stream, when the connection is closed. */
export function peerValue(r: PeerRecord, end?: number): Value {
	const m: { [key: string]: Value } = {
		"peer-id": r.peer,
		address: r.address,
		since: r.since,
		direction: r.direction,
		"open-calls": end === undefined ? openCalls(r.conn) : 0,
		// over a relay or direct (local transport counts as direct); kept peer (VM18)
		via: r.address === "relay" ? "relay" : "direct",
		transport: r.transport,
		keep: r.keep,
	};
	if (end !== undefined) m.end = end;
	return m;
}

/** Queue of a live stream: the producer appends, the handler sends with credit. */
export type Feed = { items: Value[]; over: boolean; wake?: () => void };

/**
 * Appends an item to a live stream and wakes the sender. If `ADMIN_LIVE_BACKLOG` items
 * are already waiting, the item is dropped and the stream is marked as overrun; it then
 * ends with 429.
 */
export function push(f: Feed, v: Value): void {
	if (f.items.length >= ADMIN_LIVE_BACKLOG) f.over = true;
	else f.items.push(v);
	f.wake?.();
}

/** Sends whatever comes until the call is canceled or the receiver is too slow. */
export async function follow(f: Feed, out: (v: Value) => Promise<void>, signal: AbortSignal): Promise<never> {
	for (;;) {
		while (f.items.length > 0) await out(f.items.shift()!);
		if (f.over) throw callError(CODE.tooMany, "live stream consumed too slowly");
		if (signal.aborted) throw callError(CODE.canceled);
		await new Promise<void>((resolve) => {
			f.wake = resolve;
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		f.wake = undefined;
	}
}

function boolArg(v: Value | undefined): boolean {
	if (typeof v !== "boolean") throw callError(CODE.badRequest, "live must be bool");
	return v;
}

const bytesS = (desc: string, opt?: boolean): Value => (opt ? { t: "bytes", opt: true, desc } : { t: "bytes", desc });
const strS = (desc: string): Value => ({ t: "str", desc });
const strs = (desc: string): Value => ({ t: "array", items: { t: "str" }, desc });
/** Scope of a root (PLANUNG BR1, BR10) or `null` = unrestricted. */
const SCOPE_OR_NULL: { [key: string]: Value } = {
	t: "union",
	elems: [{ t: "struct", fields: { prefixes: { t: "array", items: { t: "str" }, opt: true }, groups: { t: "array", items: { t: "str" }, opt: true }, maxDays: { t: "uint", min: 1, max: MAX_SCOPE_DAYS, opt: true } } }, { t: "null" }],
	desc: "scope",
};
const tuple = (...elems: Value[]): Value => ({ t: "tuple", elems });
const NULL: Value = { t: "null" };
/** Arguments of admin.invites.create (PLANUNG 68, EL5). */
const INVITE_CREATE: Value = {
	t: "struct",
	fields: {
		groups: { t: "array", items: { t: "str" }, min: 1, max: MAX_INVITE_GROUPS },
		uses: { t: "uint", min: 1, max: MAX_INVITE_USES, opt: true },
		expiresS: { t: "uint", min: INVITE_EXPIRES_S.min, max: INVITE_EXPIRES_S.max, opt: true },
		validS: { t: "uint", min: INVITE_VALID_S.min, max: INVITE_VALID_S.max, opt: true },
		confirm: { t: "bool", opt: true },
		mutual: { t: "bool", opt: true },
		device: { t: "bool", opt: true },
		net: { t: "bool", opt: true },
		anywhere: { t: "bool", opt: true },
		label: { t: "str", max: MAX_INVITE_LABEL, opt: true },
	},
	desc: "invitation",
};

const listOf = (items: Value): { [key: string]: Value } => ({ t: "array", items });
const struct = (fields: { [key: string]: Value }): Value => ({ t: "struct", fields });
const BYTES: Value = { t: "bytes" };
const STR: Value = { t: "str" };
const UINT: Value = { t: "uint" };
const orNull = (s: Value): Value => ({ t: "union", elems: [s, NULL] });

/** Result of admin.privacy.export (`privacy-export`, Appendix C). */
const PRIVACY_EXPORT = struct({
	"peer-id": BYTES,
	tokens: listOf(listOf(BYTES)),
	log: listOf({ t: "array" }),
	"log-total": UINT,
	connections: listOf({ t: "map" }),
	keys: listOf(BYTES),
	invites: listOf(struct({ id: STR, label: orNull(STR), time: UINT, until: UINT, groups: { t: "array", items: STR, opt: true } })),
	devices: listOf(struct({ root: BYTES, lost: { t: "bool" } })),
	reports: listOf(struct({ to: BYTES, about: BYTES, kind: { t: "enum", enum: ["revoke", "lost", "gone"] } })),
	from: listOf(struct({ ref: BYTES, peer: BYTES, time: UINT, devices: listOf(BYTES), lost: listOf(BYTES), key: { t: "bool" }, inviter: { ...(BYTES as object), opt: true } as Value, back: { ...(STR as object), opt: true } as Value })),
	config: listOf(struct({ path: STR, value: STR })),
	records: listOf(struct({ addresses: listOf(STR), time: UINT, until: UINT })),
	attempts: listOf(struct({ dial: UINT, punch: UINT, addresses: listOf(STR), "tcp-until": { t: "uint", opt: true } })),
	renewals: listOf(struct({ out: orNull({ t: "bool" }), time: orNull(UINT), waiting: orNull(UINT), signed: listOf(UINT), passed: listOf(UINT) })),
	revocations: UINT,
	dht: { ...listOf(struct({ address: STR, seen: UINT })), opt: true },
	"dht-verify": { ...listOf(struct({ until: orNull(UINT), failed: listOf(STR) })), opt: true },
});
/** Result of admin.privacy.delete (`privacy-delete`, Appendix C). */
const PRIVACY_DELETE = struct({
	deleted: struct({ tokens: UINT, keys: UINT, invites: UINT, records: UINT, attempts: UINT, dht: { t: "uint", opt: true } }),
	retained: struct({ log: UINT, "log-until": orNull(UINT), revocations: UINT, connections: UINT, devices: UINT, reports: UINT, from: UINT, config: UINT, renewals: UINT }),
});

/**
 * Descriptions and schemas of the admin API for `$describe` (SPEC 7.2, 11.1, PLANUNG 3b.4);
 * same in Go and Rust (vectors/schema.json). The node checks `args` before the handler.
 */
export const ADMIN_DESCRIBE: { [name: string]: { [key: string]: Value } } = {
	"admin.status": { desc: "node state", args: tuple(), result: { t: "map" } },
	"admin.peers": { desc: "connections; with live, new and ended ones follow", args: tuple({ t: "bool", desc: "live" }), item: { t: "map" }, result: { t: "uint" } },
	"admin.log": { desc: "audit log from since (time in ms); with live, new entries follow", args: tuple({ t: "uint", desc: "since" }, { t: "bool", desc: "live" }), item: { t: "array" }, result: { t: "uint" } },
	"admin.roots.ls": { desc: "roots from node.json", args: tuple(), result: { t: "array", items: { t: "bytes" } } },
	"admin.roots.add": {
		desc: "add a root; a scope only for a new root",
		args: tuple(bytesS("root-id"), { t: "union", elems: [{ t: "bytes" }, { t: "null" }], opt: true, desc: "root-pq-key" }, { ...SCOPE_OR_NULL, opt: true }),
		result: NULL,
	},
	"admin.roots.info": { desc: "roots from node.json with their scopes", args: tuple(), result: { t: "array", items: { t: "map" } } },
	"admin.roots.scope": { desc: "set the scope of a root; null = unrestricted", args: tuple(bytesS("root-id"), SCOPE_OR_NULL), result: NULL },
	"admin.roots.remove": { desc: "remove a root", args: tuple(bytesS("root-id")), result: NULL },
	"admin.groups.ls": { desc: "groups with methods and prefixes", args: tuple(), result: { t: "array", items: tuple({ t: "str" }, { t: "array", items: { t: "str" } }, { t: "array", items: { t: "str" } }) } },
	"admin.groups.set": { desc: "set a group (replaces it completely)", args: tuple(strS("name"), strs("methods"), strs("prefixes")), result: NULL },
	"admin.groups.remove": { desc: "remove a group", args: tuple(strS("name")), result: NULL },
	"admin.tokens.ls": { desc: "own tokens (token-refs)", args: tuple(), result: { t: "array", items: { t: "bytes" } } },
	"admin.tokens.put": { desc: "add an own token in text form; with root-id also of a root this node does not trust", args: tuple(strS("token-text"), bytesS("root-id", true)), result: { t: "bytes" } },
	"admin.tokens.remove": { desc: "remove an own token", args: tuple(bytesS("token-ref")), result: NULL },
	"admin.revocations.put": { desc: "add a revocation", args: tuple(bytesS("entry")), result: NULL },
	"admin.privacy.export": { desc: "export: everything the node stores about this peer ID", args: tuple(bytesS("peer-id")), result: PRIVACY_EXPORT },
	"admin.privacy.log": { desc: "audit log entries of this peer ID, oldest first", args: tuple(bytesS("peer-id")), item: { t: "array" }, result: { t: "uint" } },
	"admin.privacy.delete": { desc: "deletion: what was deleted, and how much stays until the end of the period or in the operator's settings", args: tuple(bytesS("peer-id")), result: PRIVACY_DELETE },
	"admin.config.get": { desc: "settings from node.json with defaults", args: tuple(), result: { t: "map" } },
	"admin.dht.lookup": { desc: "look for the address record of a peer in the DHT, only there", args: tuple(bytesS("peer-id")), result: { t: "union", elems: [{ t: "bytes" }, NULL] } },
	"admin.invites.ls": { desc: "invitations with redemptions, never the code", args: tuple(), result: { t: "array", items: { t: "map" } } },
	"admin.invites.create": {
		desc: "create an invitation; the code is only in the text",
		args: tuple(INVITE_CREATE),
		result: { t: "struct", fields: { id: { t: "str" }, text: { t: "str" }, expires: { t: "uint" }, omitted: { t: "array", items: { t: "str" }, opt: true } } },
	},
	"admin.invites.remove": { desc: "remove an open invitation", args: tuple(strS("id")), result: NULL },
	"admin.invites.close": { desc: "close an invitation: nobody redeems it any more, the tokens stay valid", args: tuple(strS("id")), result: NULL },
	"admin.invites.regroup": {
		desc: "give one peer of an invitation other groups; if one is taken away, its tokens so far are revoked and the invitation is closed",
		args: tuple(strS("id"), bytesS("peer-id"), { t: "array", items: { t: "str" }, min: 1, max: MAX_INVITE_GROUPS, desc: "groups" }),
		result: { t: "uint" },
	},
	"admin.invites.revoke": { desc: "revoke the tokens of an invitation, of all or one peer, and close it", args: tuple(strS("id"), bytesS("peer-id", true)), result: { t: "uint" } },
	"admin.invites.accept": {
		desc: "redeem an invitation of another node; the token goes to held/",
		args: tuple(strS("invite-text"), { t: "union", elems: [{ t: "array", items: { t: "str" }, max: MAX_INVITE_GROUPS }, NULL], opt: true, desc: "back-groups" }, { t: "bool", opt: true, desc: "device" }, { t: "bool", opt: true, desc: "follow" }),
		result: { t: "struct", fields: { peer: { t: "bytes" }, root: { t: "bytes" }, ref: { t: "bytes" }, back: { t: "bool" }, device: { t: "bool" } } },
	},
	"admin.invites.pending": {
		desc: "redemptions waiting for confirmation; with live, new and ended ones follow",
		args: tuple({ t: "bool", desc: "live" }),
		item: { t: "map" },
		result: { t: "uint" },
	},
	"admin.invites.confirm": { desc: "confirm or decline a waiting redemption", args: tuple(strS("id"), bytesS("peer-id"), { t: "bool", desc: "ok" }), result: NULL },
	"admin.invites.root": { desc: "invitation root for other nodes", args: tuple(), result: tuple(bytesS("root-id"), bytesS("root-pq-key", true)) },
	"admin.invites.lost": {
		desc: "report an own device lost: its root goes, its tokens are revoked, the other devices and the contacts are told, the network gets a new key",
		args: tuple(bytesS("peer-id")),
		result: { t: "struct", fields: { revoked: { t: "uint" }, waiting: { t: "uint" }, renewed: { t: "bool" } } },
	},
	"admin.invites.devices": {
		desc: "own devices",
		args: tuple(),
		result: { t: "array", items: { t: "struct", fields: { peer: { t: "bytes" }, root: { t: "bytes" }, lost: { t: "bool" }, waiting: { t: "uint" } } } },
	},
	"admin.key.status": {
		desc: "network key: who renews it, since when it applies, who is excluded; never the key itself",
		args: tuple(),
		result: {
			t: "struct",
			fields: {
				role: { t: "enum", enum: ["leads", "follows", "right", "alone"] },
				since: { t: "uint" },
				next: { t: "union", elems: [{ t: "uint" }, { t: "null" }] },
				old: { t: "union", elems: [{ t: "uint" }, { t: "null" }] },
				out: { t: "array", items: { t: "struct", fields: { peer: { t: "union", elems: [{ t: "bytes" }, { t: "null" }] }, time: { t: "uint" } } } },
				waiting: { t: "array", items: { t: "struct", fields: { peer: { t: "bytes" }, time: { t: "uint" } } } },
				renews: { t: "union", elems: [{ t: "uint" }, { t: "null" }] },
				future: { t: "uint", opt: true, desc: "the last renewal is from the future: a clock is wrong, and until then no other one is possible" },
			},
		},
	},
	"admin.key.renew": {
		desc: "renew the network key; excluded peers do not get the new one and no connection any more",
		args: tuple({
			t: "struct",
			opt: true,
			fields: {
				fast: { t: "bool", opt: true, desc: "takes over after 1 hour, not 7 days" },
				later: { t: "bool", opt: true, desc: "no second new key within 7 days: exclusions wait until then" },
				out: { t: "array", items: { t: "bytes" }, opt: true, desc: "peer IDs to exclude" },
				back: { t: "array", items: { t: "bytes" }, opt: true, desc: "peer IDs to admit again" },
			},
		}),
		result: {
			t: "struct",
			fields: {
				from: { t: "union", elems: [{ t: "uint" }, { t: "null" }] },
				also: { t: "array", items: { t: "bytes" }, desc: "other known devices of the excluded peers: they stay unless they are excluded too" },
			},
		},
	},
	"admin.config.set": {
		desc: "change settings; takes effect after restart",
		args: tuple({
			t: "struct",
			fields: {
				mode: { t: "enum", enum: ["open", "closed"], opt: true },
				listen: { t: "array", items: { t: "str" }, opt: true },
				limits: { t: "map", values: { t: "uint" }, opt: true },
				metadata: { t: "uint", opt: true },
				adminRemote: { t: "bool", opt: true },
				trustGroupsFrom: { t: "union", elems: [{ t: "array", items: { t: "str" } }, { t: "null" }], opt: true },
				invite: { t: "map", opt: true },
				log: { t: "map", opt: true },
			},
		}),
		result: NULL,
	},
};

/** The three reading methods of the admin API. */
export function adminMethods(s: AdminState, ids: { status: number; peers: number; log: number } = ADMIN_IDS): ServiceMethod[] {
	return [
		{
			name: "admin.status",
			describe: ADMIN_DESCRIBE["admin.status"]!,
			id: ids.status,
			handler: (c) => {
				if (c.args.length !== 0) throw callError(CODE.badRequest, "no arguments");
				return adminStatus(s);
			},
		},
		{
			name: "admin.peers",
			describe: ADMIN_DESCRIBE["admin.peers"]!,
			id: ids.peers,
			kind: KIND.output,
			stream: async (c, _in, out, signal) => {
				if (c.args.length !== 1) throw callError(CODE.badRequest, "[live]");
				const live = boolArg(c.args[0]);
				const f: Feed = { items: [], over: false };
				const watch = (r: PeerRecord, end?: number) => push(f, peerValue(r, end));
				if (live) s.watchers.add(watch);
				try {
					const now = [...s.conns.values()];
					for (const r of now) await out(peerValue(r));
					if (!live) return now.length;
					return await follow(f, out, signal);
				} finally {
					s.watchers.delete(watch);
				}
			},
		},
		{
			name: "admin.log",
			describe: ADMIN_DESCRIBE["admin.log"]!,
			id: ids.log,
			kind: KIND.output,
			stream: async (c, _in, out, signal) => {
				const [since, liveArg] = c.args;
				if (c.args.length !== 2 || !isUint(since)) throw callError(CODE.badRequest, "[since, live]");
				const live = boolArg(liveArg);
				if (!s.audit) {
					if (!live) return 0;
					return await follow({ items: [], over: false }, out, signal);
				}
				const f: Feed = { items: [], over: false };
				const w = watchAudit(s.audit, since, (e: AuditEntry) => {
					if (live) push(f, auditEntryValue(e));
				});
				try {
					let n = 0;
					const send = async (entries: AuditEntry[]) => {
						for (const e of entries) await out(auditEntryValue(e));
						n += entries.length;
					};
					// day by day, a long retention period does not fit into memory (PLANUNG LF6)
					for (const day of w.days) await send(readAuditDay(s.audit, day, since));
					await send(w.last);
					if (!live) return n;
					return await follow(f, out, signal);
				} finally {
					w.stop();
				}
			},
		},
	];
}

// ---------------------------------------------------------------------------
// Writing part (PLANUNG 3b.2): changes go into the authorizer immediately and atomically
// into node.json or access.datalog. `admin.roots.*` and `admin.config.set` are under the
// takeover protection (authorizer: `adminRemote`, only `right("…")`).

/** IDs of the writing methods (and `admin.config.get`). */
export const ADMIN_WRITE_IDS = {
	rootsLs: 43,
	rootsAdd: 44,
	rootsRemove: 45,
	groupsLs: 46,
	groupsSet: 47,
	groupsRemove: 48,
	tokensLs: 49,
	tokensPut: 50,
	tokensRemove: 51,
	revocationsPut: 52,
	configGet: 53,
	configSet: 54,
	rootsInfo: 83,
	rootsScope: 84,
} as const;

/** Keys that `admin.config.set` may change; roots and groups have their own methods. */
export const CONFIG_SET_KEYS = ["mode", "listen", "limits", "metadata", "adminRemote", "trustGroupsFrom", "invite", "log"];
/** Of these, the keys that only a call over the local transport may change (11.1, PLANUNG LF3). */
export const CONFIG_LOCAL_KEYS = ["log"];

const bad = (msg: string) => callError(CODE.badRequest, msg);

function writeAtomic(file: string, data: string | Uint8Array): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file + ".tmp", data, { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

/**
 * Changes node.json: reads the file, applies `f`, checks the result per 11.4 and
 * writes it via a temporary file. Returns the checked configuration.
 */
export function updateNodeJson(path: string, f: (raw: Record<string, unknown>) => void): NodeConfigFile {
	const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	f(raw);
	const { config, issues } = checkNodeConfig(raw);
	if (!config) throw bad(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
	writeAtomic(path, JSON.stringify(raw, null, "\t") + "\n");
	return config;
}

/** node.json as it is on disk now, checked; for admin.config.get and admin.privacy.*. */
export function readConfig(path: string): NodeConfigFile {
	const { config } = checkNodeConfig(JSON.parse(readFileSync(path, "utf8")));
	if (!config) throw callError(CODE.internal, "node.json invalid");
	return config;
}

/** Result of admin.config.get: the settings with all default values. */
export function configValue(c: NodeConfigFile): Value {
	return {
		profile: c.profile,
		mode: c.mode,
		listen: c.listen,
		announce: c.announce,
		roots: c.roots,
		access: c.access,
		limits: { ...c.limits },
		metadata: c.metadata,
		local: c.local,
		adminRemote: c.adminRemote,
		trustGroupsFrom: c.trustGroupsFrom,
		mdns: { ...c.mdns },
		connect: c.connect === false ? false : { ...c.connect, keep: [...c.connect.keep] },
		peers: { ...c.peers },
		pkarr: c.pkarr,
		dht: { ...c.dht },
		mainline: { ...c.mainline },
		log: { ...c.log },
		load: c.load,
		nat: { ...c.nat },
		portMapping: c.portMapping,
		relay: { serve: c.relay.serve, guests: c.relay.guests, use: c.relay.use },
		forward: { ...c.forward },
		hw: c.hw === null ? null : hwValue(c.hw),
		invite: c.invite === null ? null : { groups: c.invite.groups, confirm: c.invite.confirm },
		ws: { origins: c.ws.origins, trustedProxies: c.ws.trustedProxies, tls: c.ws.tls === null ? null : { ...c.ws.tls } },
		proxy: c.proxy,
	};
}

/** A scope from the admin API (PLANUNG BR10): checked like in node.json; `null` = unrestricted. */
function scopeArg(v: Value | undefined): RootScope | null {
	if (v === undefined || v === null) return null;
	const issues: ConfigIssue[] = [];
	const scope = checkRootScope(jsonOf(v), "scope", (path, code, message) => issues.push({ path, code, message }));
	if (scope === undefined) throw bad(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
	return scope;
}

/** `root-info` for admin.roots.info (PLANUNG BR10). */
function rootInfoValue(id: string, scope: RootScope | null): Value {
	return scope ? { id: parseRootIdText(id), scope: { ...scope } } : { id: parseRootIdText(id) };
}

/** A root entry in raw node.json as text, also inside an object; `undefined` if neither. */
function rawRootId(e: unknown): string | undefined {
	const s = typeof e === "string" ? e : e !== null && typeof e === "object" && typeof (e as { id?: unknown }).id === "string" ? (e as { id: string }).id : undefined;
	return s?.toLowerCase();
}

function bytesArg(v: Value | undefined, what: string): Uint8Array {
	if (!(v instanceof Uint8Array)) throw bad(`${what} must be bstr`);
	return v;
}

function names(v: Value | undefined, what: string): string[] {
	if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x !== "" && NAME_PATTERN.test(x))) throw bad(`${what}: list of names (${NAME_PATTERN})`);
	return v as string[];
}

/** Groups for admin.groups.ls: `[name, [* method], [* prefix]]`, sorted by name. */
export function groupsValue(facts: AccessFact[]): Value {
	const g = new Map<string, { m: string[]; p: string[] }>();
	for (const f of facts) {
		const e = g.get(f.group) ?? { m: [], p: [] };
		(f.kind === "group_right" ? e.m : e.p).push(f.value);
		g.set(f.group, e);
	}
	return [...g.keys()].sort().map((k) => [k, g.get(k)!.m, g.get(k)!.p]);
}

function saveAccess(n: NodeSetup): void {
	const cfg = readConfig(n.path);
	const name = cfg.access ?? "access.datalog";
	const text = n.access.length ? accessCode(n.access) + "\n" : "";
	writeAtomic(join(dirname(n.path), name), text);
	if (cfg.access === null) updateNodeJson(n.path, (raw) => (raw.access = name));
}

/**
 * Trusts a root at run time and in node.json (admin.roots.add, own devices EL23): authorizer,
 * `roots/<id>.pq`, revocations. A `scope` (PLANUNG BR1, ZB1) only for a new root; a known root
 * stays as it is (BR10). `false` if the ID does not match the profile.
 */
export function addNodeRoot(n: NodeSetup, id: Uint8Array, pqKey?: Uint8Array, scope?: RootScope | null): boolean {
	const text = rootIdText(id);
	const known = readConfig(n.path).roots.some((e) => rootEntryId(e) === text);
	if (!addRoot(n.authorizer, id, pqKey)) return false;
	if (!known) {
		updateNodeJson(n.path, (raw) => {
			const roots = Array.isArray(raw.roots) ? (raw.roots as unknown[]) : [];
			roots.push(scope ? { id: text, scope } : text);
			raw.roots = roots;
		});
		if (scope) setRootScope(n.authorizer, id, scope);
	}
	if (pqKey) writeAtomic(join(dirname(n.path), "roots", `${toHex(id)}.pq`), pqKey);
	const store = n.rpc.revocations;
	if (store) revokeBy(n.authorizer, addRevocationRoot(store, { rootId: id, rootPqKey: pqKey }));
	if (!n.roots.some((r) => equalBytes(r, id))) n.roots.push(id.slice());
	return true;
}

/** Stops trusting a root (admin.roots.remove, lost device EL25): its tokens go at once. */
export function removeNodeRoot(n: NodeSetup, id: Uint8Array): void {
	const text = rootIdText(id);
	updateNodeJson(n.path, (raw) => (raw.roots = (Array.isArray(raw.roots) ? (raw.roots as unknown[]) : []).filter((r) => rawRootId(r) !== text)));
	removeRoot(n.authorizer, id);
	if (n.rpc.revocations) removeRevocationRoot(n.rpc.revocations, id);
	n.roots = n.roots.filter((r) => !equalBytes(r, id));
}

/**
 * The writing methods of the admin API for a node from node.json. `conns`: the open connections
 * of a running node; a new own token is presented on them with `$present` (PLANUNG 4e.6).
 */
export function adminWriteMethods(n: NodeSetup, ids: Record<keyof typeof ADMIN_WRITE_IDS, number> = ADMIN_WRITE_IDS, opts: { conns?: () => RpcConn[] } = {}): ServiceMethod[] {
	const az = n.authorizer;
	const store = n.rpc.revocations;
	const args = (c: { args: Value[] }, k: number, usage: string) => {
		if (c.args.length !== k) throw bad(usage);
		return c.args;
	};
	return [
		{
			name: "admin.roots.ls",
			describe: ADMIN_DESCRIBE["admin.roots.ls"]!,
			id: ids.rootsLs,
			handler: (c) => {
				args(c, 0, "[]");
				return readConfig(n.path).roots.map((e) => parseRootIdText(rootEntryId(e)));
			},
		},
		{
			name: "admin.roots.info",
			describe: ADMIN_DESCRIBE["admin.roots.info"]!,
			id: ids.rootsInfo,
			handler: (c) => {
				args(c, 0, "[]");
				const roots = [...readConfig(n.path).roots].sort((a, b) => (rootEntryId(a) < rootEntryId(b) ? -1 : rootEntryId(a) > rootEntryId(b) ? 1 : 0));
				return roots.map((e) => rootInfoValue(rootEntryId(e), rootEntryScope(e)));
			},
		},
		{
			name: "admin.roots.scope",
			describe: ADMIN_DESCRIBE["admin.roots.scope"]!,
			id: ids.rootsScope,
			handler: (c) => {
				const [idArg, scopeV] = args(c, 2, "[root-id, scope / null]");
				const id = bytesArg(idArg, "root-id");
				let text: string;
				try {
					text = rootIdText(id);
					parseRootIdText(text);
				} catch {
					throw bad("not a valid root ID");
				}
				const scope = scopeArg(scopeV);
				if (!readConfig(n.path).roots.some((e) => rootEntryId(e) === text)) throw callError(CODE.notFound, "root not in node.json");
				updateNodeJson(n.path, (raw) => {
					raw.roots = (raw.roots as unknown[]).map((e) => (rawRootId(e) === text ? (scope ? { id: text, scope } : text) : e));
				});
				setRootScope(az, id, scope);
				return null;
			},
		},
		{
			name: "admin.roots.add",
			describe: ADMIN_DESCRIBE["admin.roots.add"]!,
			id: ids.rootsAdd,
			handler: (c) => {
				if (c.args.length < 1 || c.args.length > 3) throw bad("[root-id, ? root-pq-key, ? scope]");
				const id = bytesArg(c.args[0], "root-id");
				const pqKey = c.args[1] === undefined || c.args[1] === null ? undefined : bytesArg(c.args[1], "root-pq-key");
				const scope = scopeArg(c.args[2]);
				try {
					parseRootIdText(rootIdText(id));
				} catch {
					throw bad("not a valid root ID");
				}
				// PLANUNG BR10: a scope only for a new root; an existing one stays as it is.
				if (!addNodeRoot(n, id, pqKey, scope)) throw bad("root does not match the profile");
				return null;
			},
		},
		{
			name: "admin.roots.remove",
			describe: ADMIN_DESCRIBE["admin.roots.remove"]!,
			id: ids.rootsRemove,
			handler: (c) => {
				const id = bytesArg(args(c, 1, "[root-id]")[0], "root-id");
				const cfg = readConfig(n.path);
				let text: string;
				try {
					text = rootIdText(id);
					parseRootIdText(text);
				} catch {
					throw bad("not a valid root ID");
				}
				if (!cfg.roots.some((e) => rootEntryId(e) === text)) throw callError(CODE.notFound, "root not in node.json");
				removeNodeRoot(n, id);
				return null;
			},
		},
		{
			name: "admin.groups.ls",
			describe: ADMIN_DESCRIBE["admin.groups.ls"]!,
			id: ids.groupsLs,
			handler: (c) => {
				args(c, 0, "[]");
				return groupsValue(n.access);
			},
		},
		{
			name: "admin.groups.set",
			describe: ADMIN_DESCRIBE["admin.groups.set"]!,
			id: ids.groupsSet,
			handler: (c) => {
				const [g, m, p] = args(c, 3, "[name, [* method], [* prefix]]");
				const name = names([g ?? null], "name")[0]!;
				const methods = names(m, "methods");
				const prefixes = names(p, "prefixes");
				if (methods.length + prefixes.length === 0) throw bad("group without rights; to delete use admin.groups.remove");
				const facts = [
					...n.access.filter((f) => f.group !== name),
					...methods.map((value) => ({ kind: "group_right" as const, group: name, value })),
					...prefixes.map((value) => ({ kind: "group_prefix" as const, group: name, value })),
				];
				n.access.splice(0, n.access.length, ...facts);
				saveAccess(n);
				setAccess(az, n.access);
				return null;
			},
		},
		{
			name: "admin.groups.remove",
			describe: ADMIN_DESCRIBE["admin.groups.remove"]!,
			id: ids.groupsRemove,
			handler: (c) => {
				const [g] = args(c, 1, "[name]");
				if (!n.access.some((f) => f.group === g)) throw callError(CODE.notFound, "group unknown");
				const facts = n.access.filter((f) => f.group !== g);
				n.access.splice(0, n.access.length, ...facts);
				saveAccess(n);
				setAccess(az, n.access);
				return null;
			},
		},
		{
			name: "admin.tokens.ls",
			describe: ADMIN_DESCRIBE["admin.tokens.ls"]!,
			id: ids.tokensLs,
			handler: (c) => {
				args(c, 0, "[]");
				return n.held.map((b) => tokenRef(b.token)).sort((a, b) => (toHex(a) < toHex(b) ? -1 : 1));
			},
		},
		{
			name: "admin.tokens.put",
			describe: ADMIN_DESCRIBE["admin.tokens.put"]!,
			id: ids.tokensPut,
			handler: (c) => {
				if (c.args.length < 1 || c.args.length > 2) throw bad("[token-text, ? root-id]");
				const [t, rootArg] = c.args;
				if (typeof t !== "string") throw bad("token-text must be tstr");
				let b: TokenBundle;
				try {
					b = parseTokenText(t);
				} catch {
					throw bad("text form of the token invalid");
				}
				if (rootArg !== undefined) {
					// a token of a root this node does not trust (PLANUNG EL16)
					const rootId = bytesArg(rootArg, "root-id");
					try {
						parseRootIdText(rootIdText(rootId));
					} catch {
						throw bad("not a valid root ID");
					}
					const r = checkForeignToken(az, rootId, n.identity.peerId, b);
					if (r !== "ok") throw bad(`token rejected: ${r}`);
					const had = n.held.length;
					const ref = keepForeignToken(n, rootId, b);
					if (n.held.length > had) presentHeld(n, opts.conns?.() ?? [], b);
					return ref;
				}
				const r = checkToken(az, n.identity.peerId, b);
				if (r !== "ok") throw bad(`token rejected: ${r}`);
				const ref = tokenRef(b.token);
				if (!n.held.some((x) => equalBytes(tokenRef(x.token), ref))) {
					saveHeld(heldDir(n.path), b);
					n.held.push(b);
					presentHeld(n, opts.conns?.() ?? [], b);
				}
				return ref;
			},
		},
		{
			name: "admin.tokens.remove",
			describe: ADMIN_DESCRIBE["admin.tokens.remove"]!,
			id: ids.tokensRemove,
			handler: (c) => {
				const ref = bytesArg(args(c, 1, "[token-ref]")[0], "token-ref");
				const i = n.held.findIndex((x) => equalBytes(tokenRef(x.token), ref));
				if (i < 0) throw callError(CODE.notFound, "token unknown");
				n.held.splice(i, 1);
				removeHeld(heldDir(n.path), ref);
				return null;
			},
		},
		{
			name: "admin.revocations.put",
			describe: ADMIN_DESCRIBE["admin.revocations.put"]!,
			id: ids.revocationsPut,
			handler: (c) => {
				const entry = bytesArg(args(c, 1, "[entry]")[0], "entry");
				if (!store) throw callError(CODE.internal, "no revocation store");
				const r = addRevocation(store, entry);
				if (r.result === "ok") revokeBy(az, [r.revocation!]);
				else if (r.result !== "known") throw bad(`revocation rejected: ${r.result}`);
				return null;
			},
		},
		{
			name: "admin.config.get",
			describe: ADMIN_DESCRIBE["admin.config.get"]!,
			id: ids.configGet,
			handler: (c) => {
				args(c, 0, "[]");
				return configValue(readConfig(n.path));
			},
		},
		{
			name: "admin.config.set",
			describe: ADMIN_DESCRIBE["admin.config.set"]!,
			id: ids.configSet,
			handler: (c) => {
				const [m] = args(c, 1, "[{* tstr => any}]");
				if (m === null || typeof m !== "object" || Array.isArray(m) || m instanceof Uint8Array || m instanceof Map) throw bad("argument must be a map");
				const set = m as { [key: string]: Value };
				// whoever takes over a node from far away must not delete the traces (LF3)
				if (c.conn.access && CONFIG_LOCAL_KEYS.some((k) => k in set)) {
					auditConn(c.conn, "forbidden", "admin.config.set");
					throw callError(CODE.forbidden, "\"log\" can only be changed at the node itself");
				}
				for (const k of Object.keys(set)) if (!CONFIG_SET_KEYS.includes(k)) throw bad(`"${k}" cannot be changed here`);
				const cfg = updateNodeJson(n.path, (raw) => {
					for (const [k, v] of Object.entries(set)) {
						// limits, invite and log: the given keys change, the others stay (invite since BA8)
						if ((k === "limits" || k === "invite" || k === "log") && v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)) {
							const old = raw[k] !== null && typeof raw[k] === "object" ? (raw[k] as Record<string, unknown>) : {};
							raw[k] = { ...old, ...jsonOf(v) as Record<string, unknown> };
						} else raw[k] = jsonOf(v);
					}
				});
				// trustGroupsFrom takes effect at once (PLANUNG GZ6), the other keys after a restart.
				if ("trustGroupsFrom" in set && n.rpc.access) {
					n.rpc.access.trustGroupsFrom = cfg.trustGroupsFrom?.map(parseRootIdText) ?? null;
					clearGroupCache(az);
				}
				return null;
			},
		},
	];
}

/** CBOR value as JSON value (for node.json); bytes and floats are not allowed. */
function jsonOf(v: Value): unknown {
	if (v instanceof Uint8Array || v instanceof Map) throw bad("bytes and maps with other keys are not allowed");
	if (typeof v === "bigint") return Number(v);
	if (typeof v === "number" && !isInt(v)) throw bad("floats are not allowed");
	if (Array.isArray(v)) return v.map(jsonOf);
	if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonOf(x)]));
	return v;
}
