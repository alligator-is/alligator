/**
 * Configuration of a node (PLANUNG 3.2): `node.json` and `access.datalog`.
 *
 * The check is the same in TS, Go and Rust and is compared against `vectors/config.json`:
 * unknown keys are errors, missing optional values get the recommendations from
 * SPEC 9.2, and all errors are reported at once (sorted by path).
 */
import type { Hw } from "./balance.ts";
import type { Profile } from "./identity.ts";
import { NAME_PATTERN } from "./roots.ts";
import type { DhtConfig } from "./config-dht.ts";
import type { MainlineConfig } from "./config-mainline.ts";
import type { LogConfig } from "./config-log.ts";
import { checkInt, isObject } from "./config-values.ts";
export { isRelayUrl, isOrigin, isTrustedProxy, isProxyUrl, isListenAddr, isWsListen, listenHostPort, configSummary } from "./config-values.ts";
export { checkNodeConfig, NAT_KEYS, MAX_RELAY_USE } from "./config-check.ts";
export { type AccessFact, MAX_ACCESS_FACTS, parseAccess, accessCode } from "./config-access.ts";
export { type LoadedNode, type ConfigError, parseSeedFile, parseAppKeyFile, loadNodeConfig } from "./config-load.ts";

/**
 * Configurable limits of a node (`limits` in node.json, SPEC 9.2, 11.4); each has a default,
 * minimum and maximum in `LIMIT_RANGES`.
 */
export type NodeLimits = {
	connections: number;
	connectionsPerPeer: number;
	connectionsPerIp: number;
	handshakes: number;
	handshakeRate: number;
	idleTimeoutS: number;
	/** Maximum duration of handlers and blocked sends (SPEC 4), seconds; 0 = never. */
	handlerTimeoutS: number;
	inboundCalls: number;
	bufferedBytes: number;
	tokensPerPeer: number;
	tokenSize: number;
	tokenBlocks: number;
	datalogFacts: number;
	datalogIterations: number;
	datalogTimeMs: number;
	/** Deadline for admission in closed mode (8.10), seconds. */
	admissionS: number;
	/** Concurrent own connection attempts (12.1, PLANUNG VM17). */
	dials: number;
	/** Own connection attempts per target IP (IPv6 /64) and minute (VM17). */
	dialsPerIp: number;
	/** Fetches of the static key (4.1) per IP (IPv6 /64) and minute when accepting (9.2, Q9). */
	keyFetchesPerIp: number;
	/** Open `node.conn.hold` in the node (PLANUNG VM10); 0 = none. */
	holds: number;
	/** Requests to the own DHT per IP (IPv6 /64) and second (2.3, PLANUNG DH16). */
	dhtRequestsPerIp: number;
	/** Entries that one IP may bring to the own DHT per minute (DH16). */
	dhtStoresPerIp: number;
	/** Entries the node keeps for others in the own DHT (2.2, DH16); 0 = none. */
	dhtEntries: number;
	/** How long the ending node waits for running calls (6.6, PLANUNG KP3), seconds. */
	closeWaitS: number;
};

/** A checked `node.json` (SPEC 11.4) with all default values filled in. */
export type NodeConfigFile = {
	v: 1;
	/** Path of the seed file, relative to the configuration. */
	seed: string;
	/**
	 * Key of the network (4). With `appKeyFile` it is empty after `checkNodeConfig`, which reads no
	 * file; `loadNodeConfig` puts it in.
	 */
	appKey: string;
	/** Path of a file with the `appKey`, relative to the configuration; `null` = it is in `appKey`. */
	appKeyFile: string | null;
	profile: Profile;
	/** Multiaddr text, e.g. `/ip4/0.0.0.0/tcp/4100` or `/ip4/0.0.0.0/tcp/443/tls/ws` (3.1). */
	listen: string[];
	/**
	 * Addresses of the own record (SPEC 2, 11.4), multiaddr text, at most 16; `null` = the
	 * public addresses from `listen`.
	 */
	announce: string[] | null;
	/**
	 * Trusted roots (11.4): a root ID in text form (lowercase, unrestricted) or, with a scope
	 * (PLANUNG BR1), `{id, scope: {prefixes, groups}}` with both lists.
	 */
	roots: RootEntry[];
	mode: "closed" | "open";
	/** Path of `access.datalog`, relative to the configuration; `null` = no local facts. */
	access: string | null;
	limits: NodeLimits;
	/** Metadata level 0 or 1 (5.3), bits 0–1 of the features in HELLO; default 1. */
	metadata: number;
	/**
	 * Local transport (11.4): `null` = default address, a path (relative to node.json; on
	 * Windows a named pipe `\\.\pipe\…`) or `false` = disabled.
	 */
	local: string | false | null;
	/** Takeover protection (11.1): `admin.roots.*` and `admin.config.set` also over the network. */
	adminRemote: boolean;
	/**
	 * Roots whose tokens may confirm groups of peers (PLANUNG GZ6), in text form; `null` = all
	 * trusted roots (default), `[]` = none. Entries that are not among the roots count nothing.
	 */
	trustGroupsFrom: string[] | null;
	/**
	 * mDNS in the LAN (SPEC 2, PLANUNG VM22): `answer` answers queries for the own blinded ID,
	 * `ask` searches peers with it. In `node.json` `true` (both), `false` or an object; missing
	 * entries are `false`, the default is off.
	 */
	mdns: MdnsConfig;
	/**
	 * The connection manager (PLANUNG VM4, VM9, VM19): `pkarr` looks at the relays in `pkarr`,
	 * `lookup` asks connected peers with `$lookup`, `keep` lists the peers held all the time;
	 * the addresses of a ticket there are hints of every connection to its peer.
	 * In `node.json` `true`, `false` or an object; missing entries have their default.
	 * `false` (kept as `false`): the manager searches nothing and dials only the application's
	 * hints.
	 */
	connect: ConnectConfig | false;
	/**
	 * Other nodes by name (11.4), each a peer ID in text form (11.2) or a ticket `alg1…` (2) whose
	 * addresses are hints of every connection to it; `namedPeer` returns the peer ID. A list for a
	 * service with several instances (PLANUNG SA5), see `namedCall`; a list of one is kept as text.
	 */
	peers: Record<string, string | string[]>;
	/** pkarr relays (SPEC 2): publish the encrypted ticket there; `[]` = off (default, 13.2). */
	pkarr: string[];
	/**
	 * The own DHT (SPEC 2.1–2.4, PLANUNG DH1), off by default: finds peers only by their peer ID
	 * and publishes the own addresses, encrypted.
	 */
	dht: DhtConfig;
	/** Mainline DHT (2.5); off without `"mainline"`. */
	mainline: MainlineConfig;
	/** How long the audit log keeps its entries and the whole IP addresses in them (13.3). */
	log: LogConfig;
	/** Offer `node.load.get` and `node.load.watch` (12.5, 13.2); default `false`. */
	load: boolean;
	/**
	 * Reachability help and hole punching (12.2, 12.4, PLANUNG Y1–Y5), each on its own:
	 * `observe` offers `node.nat.observed`, `dialback` offers `node.nat.dialback`, `punch`
	 * offers `node.nat.punch`/`node.nat.sync` and allows `nodeHolePunch`. In `node.json`
	 * `true`, `false` or an object; missing entries are `true`.
	 */
	nat: NatConfig;
	/** Ask the router per UPnP-IGD for a forwarding of the own port (12.2, D7); default `false`. */
	portMapping: boolean;
	/**
	 * Relay (12.3): `serve` offers `node.relay.*` to peers with the right, `guests` also lets
	 * peers without a right connect for a short time, so that they can redeem an invitation
	 * (PLANUNG RF1–RF8); both default off. `use`: relays to hold a reservation at.
	 */
	relay: { serve: boolean; guests: boolean; use: string[] };
	/**
	 * Port forwarding (SPEC 12.6), default none: names of TCP targets `host:port` that peers with
	 * the right to `node.forward.open` reach through this node. At most 32.
	 */
	forward: Record<string, string>;
	/** Equipment for `node.load.*` (12.5); `null` = none given. */
	hw: Hw | null;
	/** WebSocket (3.1): allowed browser origins, trusted proxies, TLS when listening. */
	ws: WsConfig;
	/** HTTP proxy for outgoing connections (3.1): `null` = from the environment, `false` = none. */
	proxy: string | false | null;
	/** Invitations (PLANUNG 68, EL4); `null` = off (default, 13.2). */
	invite: InviteConfig | null;
};

/**
 * `"invite"` in node.json (PLANUNG 68, EL4): the groups invitations may grant (scope of
 * the own invitation root, EL3) and whether every redemption needs a confirmation (EL14).
 */
export type InviteConfig = { groups: string[]; confirm: boolean };

/** `"ws"` in node.json (SPEC 3.1, 11.4). */
export type WsConfig = {
	/** Origins allowed for browsers; `["*"]` = all; empty = no browser. */
	origins: string[];
	/** IP addresses or prefixes whose `Forwarded`/`X-Forwarded-For` is believed. */
	trustedProxies: string[];
	/** Certificate and key (PEM, paths relative to node.json) for `/tls/ws` when listening. */
	tls: { cert: string; key: string } | null;
};

/** At most this many origins in `ws.origins`. */
export const MAX_WS_ORIGINS = 64;
/** At most this many entries in `ws.trustedProxies`. */
export const MAX_TRUSTED_PROXIES = 16;

/** Default, minimum and maximum of each limit (default = recommendation from SPEC 9.2). */
export const LIMIT_RANGES: Record<keyof NodeLimits, [number, number, number]> = {
	connections: [1024, 1, 1_000_000],
	connectionsPerPeer: [4, 1, 1024],
	connectionsPerIp: [16, 1, 65_536],
	handshakes: [64, 1, 65_536],
	handshakeRate: [10, 1, 10_000],
	idleTimeoutS: [300, 0, 86_400],
	handlerTimeoutS: [300, 0, 86_400],
	inboundCalls: [64, 1, 4096],
	bufferedBytes: [8 * 1024 * 1024, 65_536, 1 << 30],
	tokensPerPeer: [8, 1, 64],
	tokenSize: [4096, 256, 65_536],
	tokenBlocks: [8, 1, 64],
	datalogFacts: [1000, 1, 100_000],
	datalogIterations: [100, 1, 10_000],
	datalogTimeMs: [5, 1, 1000],
	admissionS: [10, 1, 60],
	dials: [8, 1, 256],
	dialsPerIp: [10, 1, 1000],
	keyFetchesPerIp: [10, 1, 10_000],
	holds: [256, 0, 65_536],
	dhtRequestsPerIp: [50, 1, 10_000],
	dhtStoresPerIp: [30, 1, 10_000],
	dhtEntries: [10_000, 0, 1_000_000],
	closeWaitS: [2, 1, 3600],
};

/** Default limits: the recommendations from SPEC 9.2. */
export const DEFAULT_NODE_LIMITS = Object.fromEntries(Object.entries(LIMIT_RANGES).map(([k, [d]]) => [k, d])) as NodeLimits;

/**
 * Kind of a finding: `missing` key, wrong `type`, value out of `range`, wrong `format`,
 * `unknown` key, `duplicate` entry, value not allowed in the `profile`, or a `conflict`
 * between settings.
 */
export type IssueCode = "missing" | "type" | "range" | "format" | "unknown" | "duplicate" | "profile" | "conflict";
/**
 * A finding of the check: path of the value (e.g. `limits.connections`, empty for the whole
 * file), its kind and a message.
 */
export type ConfigIssue = { path: string; code: IssueCode; message: string };

/** At most this many addresses in `announce` (as in the record, SPEC 2). */
export const MAX_ANNOUNCE = 16;
/** At most this many pkarr relays. */
export const MAX_PKARR_RELAYS = 8;

/** Most groups in `invite.groups` (EL3). */
export const MAX_ROOT_GROUPS = 16;

/**
 * What tokens of a root may do on this node (PLANUNG BR2): method prefixes and groups. `maxDays`: a token
 * counts only if it ends within so many days (8.12, PLANUNG MD1); missing = no such limit.
 */
export type RootScope = { prefixes: string[]; groups: string[]; maxDays?: number };

/** A root in `roots`: its ID (unrestricted) or ID with scope (PLANUNG BR1). */
export type RootEntry = string | { id: string; scope: RootScope };

/** At most this many prefixes and groups in a scope (PLANUNG BR3). */
export const MAX_SCOPE_ENTRIES = 32;

/** Most days in `maxDays` of a scope. */
export const MAX_SCOPE_DAYS = 365;

/** ID of a root entry in text form. */
export function rootEntryId(e: RootEntry): string {
	return typeof e === "string" ? e : e.id;
}

/** Scope of a root entry; `null` = unrestricted. */
export function rootEntryScope(e: RootEntry): RootScope | null {
	return typeof e === "string" ? null : e.scope;
}

/** Group name (PLANUNG GZ1): name as in 8.3, not empty. */
function isGroupName(s: string): boolean {
	return s !== "" && NAME_PATTERN.test(s);
}

/**
 * Checks a scope (PLANUNG BR3); `null`/missing = unrestricted. Findings go to `add` with paths
 * below `path`; the result is the scope with both lists, or `undefined` on an error.
 */
export function checkRootScope(v: unknown, path: string, add: (path: string, code: IssueCode, message: string) => void): RootScope | null | undefined {
	if (v === undefined || v === null) return null;
	if (!isObject(v)) {
		add(path, "type", "scope must be an object");
		return undefined;
	}
	let ok = true;
	for (const k of Object.keys(v)) {
		if (k !== "prefixes" && k !== "groups" && k !== "maxDays") {
			add(`${path}.${k}`, "unknown", `unknown key "${k}"`);
			ok = false;
		}
	}
	const names = (key: "prefixes" | "groups", valid: (s: string) => boolean): string[] => {
		const l = v[key];
		const p = `${path}.${key}`;
		if (l === undefined) return [];
		if (!Array.isArray(l)) {
			add(p, "type", `"${key}" must be a list`);
			ok = false;
			return [];
		}
		if (l.length > MAX_SCOPE_ENTRIES) {
			add(p, "range", `at most ${MAX_SCOPE_ENTRIES} entries`);
			ok = false;
		}
		const seen = new Set<string>();
		l.forEach((x, j) => {
			if (typeof x !== "string" || !valid(x)) {
				add(`${p}[${j}]`, "format", key === "prefixes" ? "not a method prefix (SPEC 8.3)" : "not a group name (SPEC 8.3, not empty)");
				ok = false;
			} else if (seen.has(x)) {
				add(`${p}[${j}]`, "duplicate", "appears twice in the list");
				ok = false;
			} else seen.add(x);
		});
		return [...seen];
	};
	const prefixes = names("prefixes", (s) => NAME_PATTERN.test(s));
	const groups = names("groups", isGroupName);
	const { maxDays } = v;
	const wrong = maxDays === undefined ? undefined : checkInt(maxDays, 1, MAX_SCOPE_DAYS);
	if (wrong) {
		add(`${path}.maxDays`, wrong, `must be a whole number of days, 1 to ${MAX_SCOPE_DAYS}`);
		ok = false;
	}
	return ok ? { prefixes, groups, ...(maxDays === undefined ? {} : { maxDays: maxDays as number }) } : undefined;
}

/**
 * Reachability help and hole punching (12.2, 12.4): `observe` offers `node.nat.observed`,
 * `dialback` offers `node.nat.dialback`, `punch` offers `node.nat.punch`/`node.nat.sync` and
 * allows hole punching.
 */
export type NatConfig = { observe: boolean; dialback: boolean; punch: boolean };

/** `"mdns"` (PLANUNG VM22): answer queries, ask for peers. */
export type MdnsConfig = { answer: boolean; ask: boolean };

/**
 * `"connect"` (PLANUNG 71, configuration): sources of the connection manager, automatic
 * hole punching (`punch`, VM7; only with `"nat": {"punch": true}`), dialing over QUIC (`quic`,
 * 3.2; without effect here, this library has no QUIC) and the kept peers (VM9), each a peer ID in
 * text form (11.2) or a ticket `alg1…` (2).
 */
export type ConnectConfig = { pkarr: boolean; lookup: boolean; punch: boolean; quic: boolean; keep: string[] };
