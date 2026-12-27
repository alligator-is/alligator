/**
 * The check of a parsed node.json (PLANUNG 3.2): every key, the defaults from SPEC 9.2 and all
 * errors at once, with the parsers of `nat`, `ws` and `relay.use`.
 */
import { toHex } from "./bytes.ts";
import { parseHw, type Hw } from "./balance.ts";
import type { Value } from "./cbor.ts";
import { dhtConfig } from "./config-dht.ts";
import { mainlineConfig } from "./config-mainline.ts";
import { logConfig } from "./config-log.ts";
import { MAX_METADATA_LEVEL } from "./hello.ts";
import { parsePeerIdText, type Profile } from "./identity.ts";
import { parseTicket, TICKET_PREFIX } from "./ticket.ts";
import { checkPeerAddr, parseMultiaddr, relayBase, webSocketTarget } from "./multiaddr.ts";
import { NAME_PATTERN, parseRootIdText, rootIdProfile, rootIdText } from "./roots.ts";
import {
	type NodeLimits,
	type NodeConfigFile,
	type InviteConfig,
	type WsConfig,
	MAX_WS_ORIGINS,
	MAX_TRUSTED_PROXIES,
	LIMIT_RANGES,
	DEFAULT_NODE_LIMITS,
	type IssueCode,
	type ConfigIssue,
	MAX_ANNOUNCE,
	MAX_PKARR_RELAYS,
	MAX_ROOT_GROUPS,
	type RootEntry,
	checkRootScope,
	type ConnectConfig,
	type MdnsConfig,
	type NatConfig,
} from "./config.ts";
import { isRelayUrl, isOrigin, isTrustedProxy, isProxyUrl, isForwardTarget, isObject, isListenAddr, isWsListen, checkInt } from "./config-values.ts";

const TOP_KEYS = ["v", "seed", "appKey", "appKeyFile", "profile", "listen", "announce", "mdns", "connect", "peers", "pkarr", "dht", "mainline", "roots", "mode", "metadata", "local", "access", "limits", "adminRemote", "trustGroupsFrom", "log", "load", "nat", "portMapping", "relay", "forward", "hw", "invite", "ws", "proxy"];

/** Known keys of `hw` (12.5); others are `unknown` in node.json, where typing errors should show. */
const HW_KEYS = { top: ["cpu", "ram", "gpu", "net"], cpu: ["cores", "score"], gpu: ["vram", "score", "api"], net: ["up", "down"] };

/** An `appKey` has at most this many bytes (4). */
export const MAX_APP_KEY = 256;

export const utf8Length = (s: string) => new TextEncoder().encode(s).length;

/** Checks the groups of `invite.groups`: 1 to 16 distinct names (8.3); `undefined` on an error. */
function checkRootGroups(v: unknown, path: string, add: (path: string, code: IssueCode, message: string) => void): string[] | undefined {
	if (v === undefined) {
		add(path, "missing", "groups of the scope missing");
		return undefined;
	}
	if (!Array.isArray(v)) {
		add(path, "type", "groups must be a list");
		return undefined;
	}
	let ok = true;
	if (v.length === 0 || v.length > MAX_ROOT_GROUPS) {
		add(path, "range", `1 to ${MAX_ROOT_GROUPS} groups`);
		ok = false;
	}
	const seen = new Set<string>();
	v.forEach((g: unknown, j: number) => {
		const p = `${path}[${j}]`;
		if (typeof g !== "string") {
			add(p, "type", "group must be a string");
			ok = false;
		} else if (g === "" || !NAME_PATTERN.test(g)) {
			add(p, "format", "not a valid group name (SPEC 8.3)");
			ok = false;
		} else if (seen.has(g)) {
			add(p, "duplicate", "group appears twice in the list");
			ok = false;
		} else seen.add(g);
	});
	return ok ? (v as string[]) : undefined;
}

/** Checks a parsed `node.json`; returns the complete configuration or all errors. */
export function checkNodeConfig(raw: unknown): { config?: NodeConfigFile; issues: ConfigIssue[] } {
	const issues: ConfigIssue[] = [];
	const add = (path: string, code: IssueCode, message: string) => issues.push({ path, code, message });
	if (!isObject(raw)) return { issues: [{ path: "", code: "type", message: "configuration must be a JSON object" }] };
	for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) add(k, "unknown", `unknown key "${k}"`);

	const str = (key: string, required: boolean): string | undefined => {
		const v = raw[key];
		if (v === undefined) {
			if (required) add(key, "missing", `"${key}" is missing`);
			return undefined;
		}
		if (typeof v !== "string") {
			add(key, "type", `"${key}" must be a string`);
			return undefined;
		}
		return v;
	};

	if (raw.v === undefined) add("v", "missing", "\"v\" is missing (version of the file, 1)");
	else {
		const c = checkInt(raw.v, 1, 1);
		if (c) add("v", c, "\"v\" must be 1");
	}

	const seed = str("seed", true);
	if (seed === "") add("seed", "format", "path of the seed file is empty");

	// exactly one of appKey and appKeyFile (PLANUNG AK3)
	const appKey = str("appKey", false);
	if (appKey !== undefined && (appKey.length === 0 || utf8Length(appKey) > MAX_APP_KEY)) add("appKey", "format", "appKey must be 1 to 256 bytes long");
	const appKeyFile = str("appKeyFile", false);
	if (raw.appKey === undefined && raw.appKeyFile === undefined) add("appKey", "missing", "\"appKey\" or \"appKeyFile\" is missing");
	else if (appKeyFile === "") add("appKeyFile", "format", "path of the app key file is empty");
	else if (appKeyFile !== undefined && raw.appKey !== undefined) add("appKeyFile", "conflict", "only one of \"appKey\" and \"appKeyFile\"");

	const profileRaw = str("profile", false);
	let profile: Profile = "pq";
	if (profileRaw !== undefined) {
		if (profileRaw === "pq" || profileRaw === "classic") profile = profileRaw;
		else add("profile", "format", "profile must be \"pq\" or \"classic\"");
	}

	const modeRaw = str("mode", false);
	let mode: NodeConfigFile["mode"] = "closed";
	if (modeRaw !== undefined) {
		if (modeRaw === "closed" || modeRaw === "open") mode = modeRaw;
		else add("mode", "format", "mode must be \"closed\" or \"open\"");
	}

	let access: string | null = null;
	if (raw.access !== undefined && raw.access !== null) {
		if (typeof raw.access !== "string") add("access", "type", "\"access\" must be a string or null");
		else if (raw.access === "") add("access", "format", "path of access.datalog is empty");
		else access = raw.access;
	}

	const list = (key: string, each: (s: string, path: string) => string | undefined): string[] => {
		const v = raw[key];
		if (v === undefined) return [];
		if (!Array.isArray(v)) {
			add(key, "type", `"${key}" must be a list`);
			return [];
		}
		const out: string[] = [];
		v.forEach((x, i) => {
			const path = `${key}[${i}]`;
			if (typeof x !== "string") add(path, "type", "entry must be a string");
			else {
				const r = each(x, path);
				if (r !== undefined) out.push(r);
			}
		});
		return out;
	};

	const listen = list("listen", (s, path) => {
		if (isListenAddr(s)) return s;
		add(path, "format", `not an address to listen on: ${s} (e.g. /ip4/0.0.0.0/tcp/4100)`);
		return undefined;
	});

	let announce: string[] | null = null;
	if (raw.announce !== undefined && raw.announce !== null) {
		const seenMa = new Set<string>();
		announce = list("announce", (s, path) => {
			let b: Uint8Array;
			try {
				b = parseMultiaddr(s);
				checkPeerAddr(b);
			} catch {
				add(path, "format", `not a valid multiaddr: ${s}`);
				return undefined;
			}
			const k = toHex(b);
			if (seenMa.has(k)) {
				add(path, "duplicate", "address appears twice in the list");
				return undefined;
			}
			seenMa.add(k);
			return s;
		});
		if (Array.isArray(raw.announce) && raw.announce.length > MAX_ANNOUNCE) add("announce", "range", `at most ${MAX_ANNOUNCE} addresses (SPEC 2)`);
	}

	const rootId = (s: string, path: string, seen: Set<string>): string | undefined => {
		let id: Uint8Array;
		try {
			id = parseRootIdText(s);
		} catch {
			add(path, "format", "not a valid root ID");
			return;
		}
		const text = rootIdText(id);
		if (seen.has(text)) {
			add(path, "duplicate", "root appears twice in the list");
			return;
		}
		seen.add(text);
		if (profile === "pq" && rootIdProfile(id) === "classic") {
			add(path, "profile", "root in profile classic has no PQ seal and grants no rights in profile pq (SPEC 8.11)");
			return;
		}
		return text;
	};
	const rootList = (key: string) => {
		const seen = new Set<string>();
		return list(key, (s, path) => rootId(s, path, seen));
	};
	// PLANUNG BR1: a root ID or {id, scope}; unrestricted roots always as text.
	const roots: RootEntry[] = [];
	if (raw.roots !== undefined) {
		if (!Array.isArray(raw.roots)) add("roots", "type", "\"roots\" must be a list");
		else {
			const seen = new Set<string>();
			raw.roots.forEach((x: unknown, i: number) => {
				const path = `roots[${i}]`;
				if (typeof x === "string") {
					const id = rootId(x, path, seen);
					if (id !== undefined) roots.push(id);
					return;
				}
				if (!isObject(x)) {
					add(path, "type", "entry must be a root ID or an object with id and scope");
					return;
				}
				for (const k of Object.keys(x)) if (k !== "id" && k !== "scope") add(`${path}.${k}`, "unknown", `unknown key "${k}"`);
				let id: string | undefined;
				if (x.id === undefined) add(`${path}.id`, "missing", "\"id\" is missing");
				else if (typeof x.id !== "string") add(`${path}.id`, "type", "\"id\" must be a string");
				else id = rootId(x.id, `${path}.id`, seen);
				const scope = checkRootScope(x.scope, `${path}.scope`, add);
				if (id !== undefined && scope !== undefined) roots.push(scope === null ? id : { id, scope });
			});
		}
	}
	// PLANUNG GZ6: null = all roots; same rules as for roots.
	const trustGroupsFrom = raw.trustGroupsFrom === undefined || raw.trustGroupsFrom === null ? null : rootList("trustGroupsFrom");

	let metadata = 1;
	if (raw.metadata !== undefined) {
		const c = checkInt(raw.metadata, 0, MAX_METADATA_LEVEL);
		if (c) add("metadata", c, "\"metadata\" must be 0 or 1 (SPEC 5.3)");
		else metadata = raw.metadata as number;
	}

	let local: string | false | null = null;
	if (raw.local !== undefined && raw.local !== null) {
		if (raw.local === false) local = false;
		else if (typeof raw.local !== "string") add("local", "type", "\"local\" must be a path, false or null");
		else if (raw.local === "") add("local", "format", "path of the local transport is empty");
		else local = raw.local;
	}

	const mdns = mdnsConfig(raw.mdns, add);
	const connect = connectConfig(raw.connect, add);
	const peers = peersConfig(raw.peers, add);
	const forward = forwardTargets(raw.forward, add);
	const seenRelay = new Set<string>();
	const pkarr = list("pkarr", (s, path) => {
		if (!isRelayUrl(s)) {
			add(path, "format", `not a pkarr relay URL: ${s} (http:// or https://)`);
			return undefined;
		}
		if (seenRelay.has(s)) {
			add(path, "duplicate", "relay appears twice in the list");
			return undefined;
		}
		seenRelay.add(s);
		return s;
	});
	if (Array.isArray(raw.pkarr) && raw.pkarr.length > MAX_PKARR_RELAYS) add("pkarr", "range", `at most ${MAX_PKARR_RELAYS} relays`);
	const dht = dhtConfig(raw.dht, add);
	const mainline = mainlineConfig(raw.mainline, add);
	const log = logConfig(raw.log, add);
	let adminRemote = false;
	if (raw.adminRemote !== undefined) {
		if (typeof raw.adminRemote !== "boolean") add("adminRemote", "type", "\"adminRemote\" must be true or false");
		else adminRemote = raw.adminRemote;
	}

	const relay = { serve: false, guests: false, use: [] as string[] };
	if (raw.relay !== undefined && raw.relay !== null) {
		if (typeof raw.relay !== "object" || Array.isArray(raw.relay)) add("relay", "type", "\"relay\" must be an object");
		else
			for (const [k, x] of Object.entries(raw.relay as Record<string, unknown>)) {
				if (k === "use") relay.use = relayUse(x, add);
				else if (k !== "serve" && k !== "guests") add(`relay.${k}`, "unknown", `unknown key "${k}"`);
				else if (typeof x !== "boolean") add(`relay.${k}`, "type", `"relay.${k}" must be true or false`);
				else relay[k] = x;
			}
		if (relay.guests && !relay.serve) add("relay.guests", "conflict", "\"relay.guests\" needs \"serve\": true");
	}
	let invite: InviteConfig | null = null;
	if (raw.invite !== undefined && raw.invite !== null) {
		if (typeof raw.invite !== "object" || Array.isArray(raw.invite)) add("invite", "type", "\"invite\" must be an object or null");
		else {
			const m = raw.invite as Record<string, unknown>;
			for (const k of Object.keys(m)) if (k !== "groups" && k !== "confirm") add(`invite.${k}`, "unknown", `unknown key "${k}"`);
			const groups = checkRootGroups(m.groups, "invite.groups", add);
			let confirm = false;
			if (m.confirm !== undefined) {
				if (typeof m.confirm !== "boolean") add("invite.confirm", "type", "\"invite.confirm\" must be true or false");
				else confirm = m.confirm;
			}
			if (groups) invite = { groups, confirm };
		}
	}
	const nat = natConfig(raw.nat, add);
	const ws = wsConfig(raw.ws, add);
	listen.forEach((s, i) => {
		if (!isWsListen(s)) return;
		if (ws.tls === null && webSocketTarget(parseMultiaddr(s)).tls) add(`listen[${i}]`, "conflict", `${s} needs "ws.tls" (certificate and key)`);
	});
	let proxy: string | false | null = null;
	if (raw.proxy !== undefined && raw.proxy !== null) {
		if (raw.proxy === false) proxy = false;
		else if (typeof raw.proxy !== "string") add("proxy", "type", "\"proxy\" must be null, false or a URL");
		else if (!isProxyUrl(raw.proxy)) add("proxy", "format", `not a proxy URL: ${raw.proxy} (http://host:port)`);
		else proxy = raw.proxy;
	}
	let portMapping = false;
	if (raw.portMapping !== undefined) {
		if (typeof raw.portMapping !== "boolean") add("portMapping", "type", "\"portMapping\" must be true or false");
		else portMapping = raw.portMapping;
	}
	let load = false;
	if (raw.load !== undefined) {
		if (typeof raw.load !== "boolean") add("load", "type", "\"load\" must be true or false");
		else load = raw.load;
	}
	let hw: Hw | null = null;
	if (raw.hw !== undefined && raw.hw !== null) {
		const h = raw.hw;
		if (!isObject(h)) add("hw", "type", "\"hw\" must be an object or null");
		else {
			const unknownIn = (v: unknown, allowed: string[], path: string) => {
				if (isObject(v)) for (const k of Object.keys(v)) if (!allowed.includes(k)) add(`${path}.${k}`, "unknown", `unknown key "${k}"`);
			};
			unknownIn(h, HW_KEYS.top, "hw");
			unknownIn(h.cpu, HW_KEYS.cpu, "hw.cpu");
			unknownIn(h.net, HW_KEYS.net, "hw.net");
			if (Array.isArray(h.gpu)) h.gpu.forEach((g, i) => unknownIn(g, HW_KEYS.gpu, `hw.gpu[${i}]`));
			try {
				hw = parseHw(h as Value);
			} catch (e) {
				add("hw", "format", e instanceof Error ? e.message : String(e));
			}
		}
	}

	const limits: NodeLimits = { ...DEFAULT_NODE_LIMITS };
	if (raw.limits !== undefined) {
		if (!isObject(raw.limits)) add("limits", "type", "\"limits\" must be an object");
		else
			for (const [k, v] of Object.entries(raw.limits)) {
				const range = LIMIT_RANGES[k as keyof NodeLimits];
				if (!range || !Object.hasOwn(LIMIT_RANGES, k)) {
					add(`limits.${k}`, "unknown", `unknown limit "${k}"`);
					continue;
				}
				const c = checkInt(v, range[1], range[2]);
				if (c) add(`limits.${k}`, c, `${k} must be an integer from ${range[1]} to ${range[2]}`);
				else limits[k as keyof NodeLimits] = v as number;
			}
	}

	issues.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	if (issues.length) return { issues };
	return { config: { v: 1, seed: seed!, appKey: appKey ?? "", appKeyFile: appKeyFile ?? null, profile, listen, announce, roots, mode, access, limits, metadata, local, adminRemote, trustGroupsFrom, mdns, connect, peers, pkarr, dht, mainline, log, load, nat, portMapping, relay, forward, hw, invite, ws, proxy }, issues };
}

/** The parts of `"mdns"` (PLANUNG VM22). */
export const MDNS_KEYS = ["answer", "ask"] as const;

/** `"mdns"`: `true` (both), `false` or an object; missing entries and the default are `false` (VM22). */
function mdnsConfig(v: unknown, add: (path: string, code: IssueCode, message: string) => unknown): MdnsConfig {
	const off: MdnsConfig = { answer: false, ask: false };
	if (v === undefined || v === false) return off;
	if (v === true) return { answer: true, ask: true };
	if (typeof v !== "object" || v === null || Array.isArray(v)) {
		add("mdns", "type", "\"mdns\" must be true, false or an object");
		return off;
	}
	for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
		if (!(MDNS_KEYS as readonly string[]).includes(k)) add(`mdns.${k}`, "unknown", `unknown key "${k}"`);
		else if (typeof x !== "boolean") add(`mdns.${k}`, "type", `"mdns.${k}" must be true or false`);
		else off[k as keyof MdnsConfig] = x;
	}
	return off;
}

/** The parts of `"connect"` (PLANUNG 71). */
export const CONNECT_KEYS = ["pkarr", "lookup", "punch", "quic", "keep"] as const;
/** At most this many kept peers (PLANUNG VM9). */
export const MAX_KEEP = 16;

/**
 * `"connect"`: `true`, `false` or an object; missing entries have their default (like `nat`).
 * `false` stays `false`: the manager is off (VM19).
 */
function connectConfig(v: unknown, add: (path: string, code: IssueCode, message: string) => unknown): ConnectConfig | false {
	const on: ConnectConfig = { pkarr: true, lookup: true, punch: true, quic: true, keep: [] };
	if (v === undefined || v === true) return on;
	if (v === false) return false;
	if (typeof v !== "object" || v === null || Array.isArray(v)) {
		add("connect", "type", "\"connect\" must be true, false or an object");
		return on;
	}
	for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
		if (!(CONNECT_KEYS as readonly string[]).includes(k)) add(`connect.${k}`, "unknown", `unknown key "${k}"`);
		else if (k === "keep") on.keep = keepList(x, add);
		else if (typeof x !== "boolean") add(`connect.${k}`, "type", `"connect.${k}" must be true or false`);
		else on[k as "pkarr" | "lookup" | "punch" | "quic"] = x;
	}
	return on;
}

/** The peer ID of an entry of `connect.keep` or `peers`: peer ID in text form or ticket (VM9). */
export function keepPeer(s: string): Uint8Array {
	return s.startsWith(TICKET_PREFIX) ? parseTicket(s).peerId : parsePeerIdText(s);
}

/** The hints of an entry of `connect.keep` or `peers`: the addresses of a ticket, none for a peer ID. */
export function keepHints(s: string): Uint8Array[] {
	return s.startsWith(TICKET_PREFIX) ? parseTicket(s).addrs : [];
}

/** At most this many entries in `peers` (11.4). */
export const MAX_NAMED_PEERS = 64;
/** Names in `peers`: 1 to 64 of these characters. */
export const PEER_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** At most this many instances under one name (PLANUNG SA5). */
export const MAX_PEER_INSTANCES = 16;

/** The entries of a name in `peers`: one, or a list for a service with several instances. */
export const peerEntries = (x: string | string[]): string[] => (typeof x === "string" ? [x] : x);

/**
 * `peers` (11.4): name → peer ID or ticket, or a list of them for a service with several instances
 * (PLANUNG SA5). Two names may mean the same peer.
 */
function peersConfig(x: unknown, add: (path: string, code: IssueCode, message: string) => unknown): Record<string, string | string[]> {
	if (x === undefined) return {};
	if (!isObject(x)) {
		add("peers", "type", "\"peers\" must be an object");
		return {};
	}
	/** The peer ID of an entry; `undefined` after an error. */
	const peerOf = (path: string, v: unknown): Uint8Array | undefined => {
		if (typeof v !== "string") return void add(path, "type", "must be a peer ID or a ticket");
		try {
			return keepPeer(v);
		} catch {
			return void add(path, "format", `not a peer ID or ticket (mistyped or incomplete?): ${v.slice(0, 16)}…`);
		}
	};
	const all = Object.entries(x);
	const good: [string, string | string[]][] = [];
	for (const [name, v] of all) {
		const path = `peers.${name}`;
		if (!PEER_NAME_PATTERN.test(name)) {
			add(path, "format", "a name has 1 to 64 characters A–Z a–z 0–9 - _ .");
		} else if (!Array.isArray(v)) {
			if (peerOf(path, v)) good.push([name, v as string]);
		} else {
			if (v.length === 0 || v.length > MAX_PEER_INSTANCES) add(path, "range", `1 to ${MAX_PEER_INSTANCES} instances`);
			const seen = new Set<string>();
			const list = v.filter((s: unknown, i: number) => {
				const at = `${path}[${i}]`;
				const peer = peerOf(at, s);
				if (!peer) return false;
				if (seen.has(toHex(peer))) return void add(at, "duplicate", "peer appears twice in the list");
				return seen.add(toHex(peer));
			}) as string[];
			good.push([name, list.length === 1 ? list[0]! : list]);
		}
	}
	if (all.length > MAX_NAMED_PEERS) add("peers", "range", `at most ${MAX_NAMED_PEERS} peers`);
	// fromEntries: a name like __proto__ stays an entry
	return Object.fromEntries(good);
}

/** At most this many targets in `forward` (12.6). */
export const MAX_FORWARD_TARGETS = 32;

/** `forward` (11.4, 12.6): name → `host:port`. Two names may mean the same target. */
function forwardTargets(x: unknown, add: (path: string, code: IssueCode, message: string) => unknown): Record<string, string> {
	if (x === undefined) return {};
	if (!isObject(x)) {
		add("forward", "type", "\"forward\" must be an object");
		return {};
	}
	const all = Object.entries(x);
	const good = all.filter(([name, v]) => {
		const path = `forward.${name}`;
		if (!PEER_NAME_PATTERN.test(name)) return void add(path, "format", "a name has 1 to 64 characters A–Z a–z 0–9 - _ .");
		if (typeof v !== "string") return void add(path, "type", "must be a target host:port");
		if (!isForwardTarget(v)) return void add(path, "format", "not a target: host:port with a DNS name, an IPv4 address or [IPv6]");
		return true;
	});
	if (all.length > MAX_FORWARD_TARGETS) add("forward", "range", `at most ${MAX_FORWARD_TARGETS} targets`);
	return Object.fromEntries(good) as Record<string, string>;
}

/** `connect.keep`: at most 16, each a peer ID or a ticket, no peer ID twice (VM9). */
function keepList(x: unknown, add: (path: string, code: IssueCode, message: string) => unknown): string[] {
	if (!Array.isArray(x)) {
		add("connect.keep", "type", "\"connect.keep\" must be a list");
		return [];
	}
	const seen = new Set<string>();
	const out: string[] = [];
	x.forEach((v, i) => {
		const path = `connect.keep[${i}]`;
		if (typeof v !== "string") return void add(path, "type", "must be a peer ID or a ticket");
		let peer: Uint8Array;
		try {
			peer = keepPeer(v);
		} catch {
			return void add(path, "format", `not a peer ID or ticket (mistyped or incomplete?): ${v.slice(0, 16)}…`);
		}
		const key = toHex(peer);
		if (seen.has(key)) return void add(path, "duplicate", "peer appears twice in the list");
		seen.add(key);
		out.push(v);
	});
	if (x.length > MAX_KEEP) add("connect.keep", "range", `at most ${MAX_KEEP} kept peers`);
	return out;
}

/** The parts of `"nat"` (PLANUNG Y1). */
export const NAT_KEYS = ["observe", "dialback", "punch"] as const;

/** `"nat"`: `true`, `false` or an object with the parts; missing ones are `true` (Y1, Y4). */
function natConfig(v: unknown, add: (path: string, code: IssueCode, message: string) => unknown): NatConfig {
	const nat: NatConfig = { observe: true, dialback: true, punch: true };
	if (v === undefined || v === true) return nat;
	if (v === false) return { observe: false, dialback: false, punch: false };
	if (typeof v !== "object" || v === null || Array.isArray(v)) {
		add("nat", "type", "\"nat\" must be true, false or an object");
		return nat;
	}
	for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
		if (!(NAT_KEYS as readonly string[]).includes(k)) add(`nat.${k}`, "unknown", `unknown key "${k}"`);
		else if (typeof x !== "boolean") add(`nat.${k}`, "type", `"nat.${k}" must be true or false`);
		else nat[k as keyof NatConfig] = x;
	}
	return nat;
}

/** `"ws"`: object with `origins`, `trustedProxies` and `tls`; missing entries get the default (3.1, 11.4). */
function wsConfig(v: unknown, add: (path: string, code: IssueCode, message: string) => unknown): WsConfig {
	const ws: WsConfig = { origins: [], trustedProxies: [], tls: null };
	if (v === undefined || v === null) return ws;
	if (typeof v !== "object" || Array.isArray(v)) {
		add("ws", "type", "\"ws\" must be an object");
		return ws;
	}
	const strings = (key: "origins" | "trustedProxies", max: number, ok: (s: string) => boolean, what: string): string[] => {
		const x = (v as Record<string, unknown>)[key];
		const out: string[] = [];
		if (x === undefined) return out;
		if (!Array.isArray(x)) {
			add(`ws.${key}`, "type", `"ws.${key}" must be a list`);
			return out;
		}
		x.forEach((e, i) => {
			const path = `ws.${key}[${i}]`;
			if (typeof e !== "string") return add(path, "type", "entry must be a string");
			if (key === "origins" && e === "*") {
				if (x.length !== 1) return add(path, "format", "\"*\" only alone");
			} else if (!ok(e)) return add(path, "format", `not ${what}: ${e}`);
			if (out.includes(e)) return add(path, "duplicate", "entry appears twice in the list");
			out.push(e);
		});
		if (x.length > max) add(`ws.${key}`, "range", `at most ${max} entries`);
		return out;
	};
	for (const k of Object.keys(v)) if (!["origins", "trustedProxies", "tls"].includes(k)) add(`ws.${k}`, "unknown", `unknown key "${k}"`);
	ws.origins = strings("origins", MAX_WS_ORIGINS, isOrigin, "an origin (http:// or https://, host, optional port)");
	ws.trustedProxies = strings("trustedProxies", MAX_TRUSTED_PROXIES, isTrustedProxy, "an IP address or prefix");
	const t = (v as Record<string, unknown>).tls;
	if (t !== undefined && t !== null) {
		if (typeof t !== "object" || Array.isArray(t)) add("ws.tls", "type", "\"ws.tls\" must be null or an object");
		else {
			// Also with errors in it: then there is no configuration, and listen gets no conflict.
			const tls = { cert: "", key: "" };
			for (const k of Object.keys(t)) if (k !== "cert" && k !== "key") add(`ws.tls.${k}`, "unknown", `unknown key "${k}"`);
			for (const k of ["cert", "key"] as const) {
				const x = (t as Record<string, unknown>)[k];
				if (x === undefined) add(`ws.tls.${k}`, "missing", `"ws.tls.${k}" is missing`);
				else if (typeof x !== "string") add(`ws.tls.${k}`, "type", `"ws.tls.${k}" must be a string`);
				else if (x === "") add(`ws.tls.${k}`, "format", "path is empty");
				else tls[k] = x;
			}
			ws.tls = tls;
		}
	}
	return ws;
}

/** At most this many relays in `"relay": {"use"}` (PLANUNG U1). */
export const MAX_RELAY_USE = 4;

function relayUse(x: unknown, add: (path: string, code: IssueCode, message: string) => void): string[] {
	const out: string[] = [];
	if (x === null) return out;
	if (!Array.isArray(x)) {
		add("relay.use", "type", "\"relay.use\" must be a list");
		return out;
	}
	const seen = new Set<string>();
	x.forEach((v, i) => {
		const path = `relay.use[${i}]`;
		if (typeof v !== "string") return add(path, "type", "entry must be a string");
		let b: Uint8Array | undefined;
		try {
			b = parseMultiaddr(v);
		} catch {
			b = undefined;
		}
		if (!b || !relayBase(b)) return add(path, "format", `not a relay address: ${v} (…/tcp/<port>/alg-relay/<peer-id> or …/udp/<port>/quic-v1/alg-relay/<peer-id>)`);
		const key = Buffer.from(b).toString("hex");
		if (seen.has(key)) return add(path, "duplicate", "relay appears twice in the list");
		seen.add(key);
		out.push(v);
	});
	if (x.length > MAX_RELAY_USE) add("relay.use", "range", `at most ${MAX_RELAY_USE} relays`);
	return out;
}
