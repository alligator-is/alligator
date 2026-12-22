/**
 * Configuration of a node (PLANUNG 3.2): `node.json` and `access.datalog`.
 *
 * The check is the same in TS, Go and Rust and is compared against `vectors/config.json`:
 * unknown keys are errors, missing optional values get the recommendations from
 * SPEC 9.2, and all errors are reported at once (sorted by path).
 */
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fromHex, toHex } from "./bytes.ts";
import { parseHw, type Hw } from "./balance.ts";
import type { Value } from "./cbor.ts";
import { alligatorError } from "./errors.ts";
import { MAX_METADATA_LEVEL } from "./hello.ts";
import type { Profile } from "./identity.ts";
import { dialTarget, parseMultiaddr, relayBase } from "./multiaddr.ts";
import { NAME_PATTERN, parseRootIdText, rootIdProfile, rootIdText } from "./roots.ts";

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
};

export type NodeConfigFile = {
	v: 1;
	/** Path of the seed file, relative to the configuration. */
	seed: string;
	appKey: string;
	profile: Profile;
	/** Multiaddr text, e.g. `/ip4/0.0.0.0/tcp/4100`. */
	listen: string[];
	/**
	 * Addresses of the own record (SPEC 2, 11.4), multiaddr text, at most 16; `null` = the
	 * public addresses from `listen`.
	 */
	announce: string[] | null;
	/**
	 * Root IDs in text form (lowercase); a root with a scope as `{id, groups}`: its tokens grant
	 * only these groups, never `admin.*` (PLANUNG 68, EL3).
	 */
	roots: RootEntry[];
	mode: "closed" | "open";
	/** Path of `access.datalog`, relative to the configuration; `null` = no local facts. */
	access: string | null;
	limits: NodeLimits;
	/** Metadata level 0–2 (5.3), bits 0–1 of the features in HELLO; default 1. */
	metadata: number;
	/**
	 * Local transport (11.4): `null` = default address, a path (relative to node.json; on
	 * Windows a named pipe `\\.\pipe\…`) or `false` = disabled.
	 */
	local: string | false | null;
	/** Takeover protection (11.1): `admin.roots.*` and `admin.config.set` also over the network. */
	adminRemote: boolean;
	/** mDNS in the LAN (SPEC 2): answer queries for the blinded ID. Default `true`. */
	mdns: boolean;
	/** pkarr relays (SPEC 2): publish the encrypted ticket there; `[]` = off (default, 14.2). */
	pkarr: string[];
	/** Offer `node.load.get` and `node.load.watch` (13.5, 14.2); default `false`. */
	load: boolean;
	/**
	 * Reachability help and hole punching (13.2, 13.4, PLANUNG Y1–Y5), each on its own:
	 * `observe` offers `node.nat.observed`, `dialback` offers `node.nat.dialback`, `punch`
	 * offers `node.nat.punch`/`node.nat.sync` and allows `nodeHolePunch`. In `node.json`
	 * `true`, `false` or an object; missing entries are `true`.
	 */
	nat: NatConfig;
	/** Ask the router per UPnP-IGD for a forwarding of the own port (13.2, D7); default `false`. */
	portMapping: boolean;
	/** Relay (13.3): `serve` offers `node.relay.*` to peers with the right; default off. */
	relay: { serve: boolean; use: string[] };
	/** Equipment for `node.load.*` (13.5); `null` = none given. */
	hw: Hw | null;
	/** Invitations (PLANUNG 68, EL4); `null` = off (default, 14.2). */
	invite: InviteConfig | null;
};

/**
 * `"invite"` in node.json (PLANUNG 68, EL4): the groups invitations may grant (scope of
 * the own invitation root, EL3) and whether every redemption needs a confirmation (EL14).
 */
export type InviteConfig = { groups: string[]; confirm: boolean };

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
};

export const DEFAULT_NODE_LIMITS = Object.fromEntries(Object.entries(LIMIT_RANGES).map(([k, [d]]) => [k, d])) as NodeLimits;

export type IssueCode = "missing" | "type" | "range" | "format" | "unknown" | "duplicate" | "profile" | "conflict";
export type ConfigIssue = { path: string; code: IssueCode; message: string };

/** At most this many addresses in `announce` (as in the record, SPEC 2). */
export const MAX_ANNOUNCE = 16;
/** At most this many pkarr relays. */
export const MAX_PKARR_RELAYS = 8;

/**
 * URL of a pkarr relay: `http://` or `https://`, then a host, at most 256 characters,
 * only visible ASCII, without `?` and `#` (same in Go and Rust).
 */
export function isRelayUrl(s: string): boolean {
	const rest = s.startsWith("https://") ? s.slice(8) : s.startsWith("http://") ? s.slice(7) : undefined;
	if (rest === undefined || s.length > 256 || rest.startsWith("/") || rest === "") return false;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x21 || c > 0x7e || c === 0x3f || c === 0x23) return false;
	}
	return true;
}

const TOP_KEYS = ["v", "seed", "appKey", "profile", "listen", "announce", "mdns", "pkarr", "roots", "mode", "metadata", "local", "access", "limits", "adminRemote", "load", "nat", "portMapping", "relay", "hw", "invite"];

/** Known keys of `hw` (13.5); others are `unknown` in node.json, where typing errors should show. */
const HW_KEYS = { top: ["cpu", "ram", "gpu", "net"], cpu: ["cores", "score"], gpu: ["vram", "score", "api"], net: ["up", "down"] };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const utf8Length = (s: string) => new TextEncoder().encode(s).length;


/** Multiaddr text to listen on: `/ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>` (same rules as `parseMultiaddr`, SPEC 2). */
export function isListenAddr(s: string): boolean {
	try {
		return dialTarget(parseMultiaddr(s)).network !== "unix";
	} catch {
		return false;
	}
}

/** Host and port of an address from `listen` (assumes a valid address). */
export function listenHostPort(ma: string): { host: string; port: number } {
	const [, , host = "", , port = "0"] = ma.split("/");
	return { host, port: Number(port) };
}

/** An entry of `roots`: a root ID in text form, or a root with a scope (PLANUNG 68, EL3). */
export type RootEntry = string | { id: string; groups: string[] };

/** Most groups in the scope of a root (EL3). */
export const MAX_ROOT_GROUPS = 16;

/** Root ID (text) of an entry of `roots`. */
export function rootEntryId(e: RootEntry): string {
	return typeof e === "string" ? e : e.id;
}

/** Groups of the scope of an entry of `roots`, or `undefined` for a root with all rights. */
export function rootEntryGroups(e: RootEntry): string[] | undefined {
	return typeof e === "string" ? undefined : e.groups;
}

/** Checks the groups of a root's scope: 1 to 16 distinct names (8.3); `undefined` on an error. */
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

/** One line to confirm at startup (same in TS, Go and Rust). */
export function configSummary(n: LoadedNode): string {
	const c = n.config;
	return `config ok: profile=${c.profile} mode=${c.mode} roots=${c.roots.length} facts=${n.access.length} listen=${c.listen.join(",") || "-"}`;
}

/** Integer in range; `1.0` and `1e3` count as integers (same in all three languages). */
function checkInt(v: unknown, min: number, max: number): IssueCode | undefined {
	if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v)) return "type";
	return v < min || v > max ? "range" : undefined;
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

	const appKey = str("appKey", true);
	if (appKey !== undefined && (appKey.length === 0 || utf8Length(appKey) > 256)) add("appKey", "format", "appKey must be 1 to 256 bytes long");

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

	const seen = new Set<string>();
	const roots: RootEntry[] = [];
	if (raw.roots !== undefined && !Array.isArray(raw.roots)) add("roots", "type", '"roots" must be a list');
	(Array.isArray(raw.roots) ? raw.roots : []).forEach((x: unknown, i: number) => {
		const path = `roots[${i}]`;
		let idValue: unknown = x;
		let idPath = path;
		let groups: string[] | undefined;
		let groupsOk = true;
		if (isObject(x)) {
			for (const k of Object.keys(x)) if (k !== "id" && k !== "groups") add(`${path}.${k}`, "unknown", `unknown key "${k}"`);
			idValue = x.id;
			idPath = `${path}.id`;
			groups = checkRootGroups(x.groups, `${path}.groups`, add);
			groupsOk = groups !== undefined;
			if (idValue === undefined) {
				add(idPath, "missing", "root ID missing");
				return;
			}
		}
		if (typeof idValue !== "string") {
			add(idPath, "type", isObject(x) ? "root ID must be a string" : "entry must be a root ID or an object with id and groups");
			return;
		}
		let id: Uint8Array;
		try {
			id = parseRootIdText(idValue);
		} catch {
			add(idPath, "format", "not a valid root ID");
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
		if (groupsOk) roots.push(groups ? { id: text, groups } : text);
	});

	let metadata = 1;
	if (raw.metadata !== undefined) {
		const c = checkInt(raw.metadata, 0, MAX_METADATA_LEVEL);
		if (c) add("metadata", c, "\"metadata\" must be an integer from 0 to 2 (SPEC 5.3)");
		else metadata = raw.metadata as number;
	}

	let local: string | false | null = null;
	if (raw.local !== undefined && raw.local !== null) {
		if (raw.local === false) local = false;
		else if (typeof raw.local !== "string") add("local", "type", "\"local\" must be a path, false or null");
		else if (raw.local === "") add("local", "format", "path of the local transport is empty");
		else local = raw.local;
	}

	let mdns = true;
	if (raw.mdns !== undefined) {
		if (typeof raw.mdns !== "boolean") add("mdns", "type", "\"mdns\" must be true or false");
		else mdns = raw.mdns;
	}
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
	if (metadata === 2 && Array.isArray(raw.pkarr) && raw.pkarr.length > 0) add("pkarr", "conflict", "in metadata level 2 pkarr is off (SPEC 5.3)");
	let adminRemote = false;
	if (raw.adminRemote !== undefined) {
		if (typeof raw.adminRemote !== "boolean") add("adminRemote", "type", "\"adminRemote\" must be true or false");
		else adminRemote = raw.adminRemote;
	}

	const relay = { serve: false, use: [] as string[] };
	if (raw.relay !== undefined && raw.relay !== null) {
		if (typeof raw.relay !== "object" || Array.isArray(raw.relay)) add("relay", "type", "\"relay\" must be an object");
		else
			for (const [k, x] of Object.entries(raw.relay as Record<string, unknown>)) {
				if (k === "use") relay.use = relayUse(x, add);
				else if (k !== "serve") add(`relay.${k}`, "unknown", `unknown key "${k}"`);
				else if (typeof x !== "boolean") add("relay.serve", "type", "\"relay.serve\" must be true or false");
				else relay.serve = x;
			}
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
	return { config: { v: 1, seed: seed!, appKey: appKey!, profile, listen, announce, roots, mode, access, limits, metadata, local, adminRemote, mdns, pkarr, load, nat, portMapping, relay, hw, invite }, issues };
}

// ---------------------------------------------------------------------------
// access.datalog (SPEC 8.4, 8.9)

/** Local group right: `group_right(g, m)` or `group_prefix(g, p)`. */
export type AccessFact = { kind: "group_right" | "group_prefix"; group: string; value: string };

/** Maximum number of facts in `access.datalog`. */
export const MAX_ACCESS_FACTS = 10_000;

/**
 * Reads `access.datalog`. Only `group_right("g", "m");` and
 * `group_prefix("g", "p");` with names per SPEC 8.3 plus comments `// …` are allowed. Errors
 * name the line (`access-syntax`).
 */
export function parseAccess(text: string): AccessFact[] {
	const facts: AccessFact[] = [];
	let i = 0;
	let line = 1;
	const fail = (msg: string): never => {
		const e = alligatorError("access-syntax", `access.datalog, line ${line}: ${msg}`) as Error & { line?: number };
		e.line = line;
		throw e;
	};
	const skip = () => {
		for (;;) {
			const c = text[i];
			if (c === "\n") {
				line++;
				i++;
			} else if (c === " " || c === "\t" || c === "\r") i++;
			else if (c === "/" && text[i + 1] === "/") while (i < text.length && text[i] !== "\n") i++;
			else return;
		}
	};
	const expect = (ch: string) => {
		skip();
		if (text[i] !== ch) fail(`"${ch}" expected`);
		i++;
	};
	const ident = (): string => {
		skip();
		const m = /^[a-z_]+/.exec(text.slice(i, i + 32));
		if (!m) fail("fact expected (group_right or group_prefix)");
		i += m![0].length;
		return m![0];
	};
	const string = (): string => {
		skip();
		if (text[i] !== '"') fail("string expected");
		const end = text.indexOf('"', i + 1);
		const nl = text.indexOf("\n", i + 1);
		if (end < 0 || (nl >= 0 && nl < end)) fail("string not terminated");
		const s = text.slice(i + 1, end);
		if (!NAME_PATTERN.test(s)) fail(`name not allowed: ${JSON.stringify(s)} (only A–Z, a–z, 0–9 and _ . : / -, at most 128 bytes)`);
		i = end + 1;
		return s;
	};
	for (;;) {
		skip();
		if (i >= text.length) return facts;
		const kind = ident();
		if (kind !== "group_right" && kind !== "group_prefix") fail(`unknown fact "${kind}"; allowed are group_right and group_prefix`);
		expect("(");
		const group = string();
		if (group === "") fail("group name is empty");
		expect(",");
		const value = string();
		if (value === "" && kind === "group_right") fail("method name is empty");
		expect(")");
		expect(";");
		if (facts.length >= MAX_ACCESS_FACTS) fail(`more than ${MAX_ACCESS_FACTS} facts`);
		facts.push({ kind: kind as AccessFact["kind"], group, value });
	}
}

/** Canonical datalog text for the authorizer: one fact per line. */
export function accessCode(facts: AccessFact[]): string {
	return facts.map((f) => `${f.kind}("${f.group}", "${f.value}");`).join("\n");
}

// ---------------------------------------------------------------------------
// Loading from the file system

/** `rootGroups`: scope of the roots that have one, by root ID in hex (EL3). */
export type LoadedNode = { path: string; config: NodeConfigFile; seed: Uint8Array; roots: Uint8Array[]; rootGroups: Map<string, string[]>; access: AccessFact[] };

/** Scopes of the entries of `roots` by root ID in hex (EL3). */
export function scopesOfRoots(roots: RootEntry[]): Map<string, string[]> {
	const m = new Map<string, string[]>();
	for (const e of roots) {
		const g = rootEntryGroups(e);
		if (g) m.set(toHex(parseRootIdText(rootEntryId(e))), g);
	}
	return m;
}

/** Error while loading; `issues` contains all findings. */
export type ConfigError = Error & { code: "config"; issues: ConfigIssue[] };

function configError(path: string, issues: ConfigIssue[]): ConfigError {
	const lines = issues.map((x) => `  ${x.path || "(file)"}: ${x.message}`);
	const e = alligatorError("config", `${path} is invalid:\n${lines.join("\n")}`) as ConfigError;
	e.issues = issues;
	return e;
}

/** Seed file: 64 hex characters, trailing whitespace allowed. */
export function parseSeedFile(text: string): Uint8Array | undefined {
	const t = text.trim();
	return /^[0-9a-fA-F]{64}$/.test(t) ? fromHex(t.toLowerCase()) : undefined;
}

/** Loads `node.json` together with seed and `access.datalog` and checks everything; paths relative to the file. */
export async function loadNodeConfig(path: string): Promise<LoadedNode> {
	const abs = resolve(path);
	const rel = (p: string) => (isAbsolute(p) ? p : resolve(dirname(abs), p));
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(abs, "utf8"));
	} catch (e) {
		throw configError(path, [{ path: "", code: "format", message: `not valid JSON (${(e as Error).message})` }]);
	}
	const { config, issues } = checkNodeConfig(raw);
	if (!config) throw configError(path, issues);
	const more: ConfigIssue[] = [];
	let seed: Uint8Array | undefined;
	try {
		seed = parseSeedFile(await readFile(rel(config.seed), "utf8"));
		if (!seed) more.push({ path: "seed", code: "format", message: "seed file must contain exactly 64 hex characters" });
	} catch {
		more.push({ path: "seed", code: "missing", message: `seed file not readable: ${rel(config.seed)}` });
	}
	let access: AccessFact[] = [];
	if (config.access !== null) {
		try {
			access = parseAccess(await readFile(rel(config.access), "utf8"));
		} catch (e) {
			const msg = (e as Error).message;
			more.push({ path: "access", code: (e as { code?: string }).code === "access-syntax" ? "format" : "missing", message: (e as { code?: string }).code === "access-syntax" ? msg : `access.datalog not readable: ${rel(config.access)}` });
		}
	}
	if (more.length) throw configError(path, more);
	return { path: abs, config, seed: seed!, roots: config.roots.map((e) => parseRootIdText(rootEntryId(e))), rootGroups: scopesOfRoots(config.roots), access };
}

export type NatConfig = { observe: boolean; dialback: boolean; punch: boolean };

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
		if (!b || !relayBase(b)) return add(path, "format", `not a relay address: ${v} (…/tcp/<port>/alg-relay/<peer-id>)`);
		const key = Buffer.from(b).toString("hex");
		if (seen.has(key)) return add(path, "duplicate", "relay appears twice in the list");
		seen.add(key);
		out.push(v);
	});
	if (x.length > MAX_RELAY_USE) add("relay.use", "range", `at most ${MAX_RELAY_USE} relays`);
	return out;
}
