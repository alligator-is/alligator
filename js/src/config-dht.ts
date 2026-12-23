/**
 * `"dht"` in node.json (SPEC 11.4, PLANUNG DH1): the settings of the own DHT and its start
 * contacts, read and checked. `dht-node.ts` starts the DHT with them; `bootstrap` and `paths` wait
 * for the search (4d.4, 4d.5). Same rules as go/config_dht.go and rust/src/config_dht.rs.
 */
import { toHex } from "./bytes.ts";
import { checkInt, isObject } from "./config-values.ts";
import type { IssueCode } from "./config.ts";
import { parsePeerId, type PeerId } from "./identity.ts";
import { ip6Text, multiaddrComponents, parseMultiaddr } from "./multiaddr.ts";
import { alligatorError } from "./errors.ts";

/** At most this many start contacts (PLANUNG DH17). */
export const MAX_DHT_BOOTSTRAP = 16;
/** At most this many separate paths of a search (PLANUNG DH14). */
export const MAX_DHT_PATHS = 4;
/** The size of a bucket; more contacts per subnet would limit nothing. */
export const MAX_DHT_PER_SUBNET = 20;

const MODES = ["auto", "server", "client"] as const;
const SCOPES = ["public", "lan"] as const;
const KEYS = ["mode", "port", "bootstrap", "scope", "verify", "paths", "perSubnet"];

/**
 * The checked form of `"dht"` in node.json, where it is `false` (default), `true` (all defaults)
 * or an object without `on`; missing entries have their default.
 */
export type DhtConfig = {
	on: boolean;
	/** `auto` (server while reachable from outside), `server` or `client` (DH2). */
	mode: (typeof MODES)[number];
	/** UDP port of a server; `null` = the number of the first TCP address in `listen` (DH3). */
	port: number | null;
	/** Start contacts, multiaddr text (`dhtBootstrapTarget`, DH17). */
	bootstrap: string[];
	/** `public`, or `lan` for networks that are private as a whole (DH11). */
	scope: (typeof SCOPES)[number];
	/** Take only contacts that have shown a token (DH14). */
	verify: boolean;
	/** Separate paths of every search, 1 to 4 (DH14). */
	paths: number;
	/** Contacts per /24 or /48 and bucket; 0 = no limit (DH12). */
	perSubnet: number;
};

/** A start contact of the DHT, where its first packet goes. */
export type DhtBootstrap = {
	/** `udp4` and `udp6` for `dns4` and `dns6`, which resolve one family only. */
	network: "udp" | "udp4" | "udp6";
	/** Name or IP, IPv6 without brackets. */
	host: string;
	port: number;
	/** Without it the first signed answer from there counts. */
	peerId?: PeerId;
};

/**
 * Reads `/<ip4|ip6|dns|dns4|dns6>/<host>/udp/<port>[/alg-dht/<peer-id>]` with a port from 1;
 * throws for any other multiaddr.
 */
export function dhtBootstrapTarget(b: Uint8Array): DhtBootstrap {
	const [host, udp, dht, more] = multiaddrComponents(b);
	const bad = () => alligatorError("multiaddr", "invalid multiaddr: not a start contact of the DHT");
	if (!host || udp?.name !== "udp" || (dht && dht.name !== "alg-dht") || more) throw bad();
	const port = (udp.value[0]! << 8) | udp.value[1]!;
	if (port === 0) throw bad();
	const peer = dht ? { peerId: parsePeerId(dht.value) } : {};
	const name = () => String.fromCharCode(...host.value);
	switch (host.name) {
		case "ip4":
			return { network: "udp", host: host.value.join("."), port, ...peer };
		case "ip6":
			return { network: "udp", host: ip6Text(host.value), port, ...peer };
		case "dns":
			return { network: "udp", host: name(), port, ...peer };
		case "dns4":
			return { network: "udp4", host: name(), port, ...peer };
		case "dns6":
			return { network: "udp6", host: name(), port, ...peer };
		default:
			throw bad();
	}
}

type Add = (path: string, code: IssueCode, message: string) => void;

/** Reads `"dht"`: `false`, `true` or an object (DH1). */
export function dhtConfig(v: unknown, add: Add): DhtConfig {
	const c: DhtConfig = { on: false, mode: "auto", port: null, bootstrap: [], scope: "public", verify: false, paths: 1, perSubnet: 2 };
	if (v === undefined) return c;
	if (typeof v === "boolean") return { ...c, on: v };
	if (!isObject(v)) {
		add("dht", "type", "\"dht\" must be true, false or an object");
		return c;
	}
	const choice = <T extends string>(key: string, allowed: readonly T[], standard: T): T => {
		const x = v[key];
		if (x === undefined) return standard;
		if (typeof x !== "string") add(`dht.${key}`, "type", `"dht.${key}" must be a string`);
		else if (!allowed.includes(x as T)) add(`dht.${key}`, "format", `"dht.${key}" must be one of ${allowed.join(", ")}`);
		else return x as T;
		return standard;
	};
	const integer = <T>(key: string, min: number, max: number, standard: T): number | T => {
		const x = v[key];
		if (x === undefined) return standard;
		const code = checkInt(x, min, max);
		if (!code) return x as number;
		add(`dht.${key}`, code, `"dht.${key}" must be an integer from ${min} to ${max}`);
		return standard;
	};
	for (const k of Object.keys(v)) if (!KEYS.includes(k)) add(`dht.${k}`, "unknown", `unknown key "${k}"`);
	c.on = true;
	c.mode = choice("mode", MODES, c.mode);
	c.scope = choice("scope", SCOPES, c.scope);
	c.paths = integer("paths", 1, MAX_DHT_PATHS, c.paths);
	c.perSubnet = integer("perSubnet", 0, MAX_DHT_PER_SUBNET, c.perSubnet);
	if (v.port !== null) c.port = integer("port", 1, 65535, c.port); // null: the port of the first TCP address
	if (v.verify !== undefined) {
		if (typeof v.verify === "boolean") c.verify = v.verify;
		else add("dht.verify", "type", "\"dht.verify\" must be true or false");
	}
	if (v.bootstrap !== undefined) c.bootstrap = bootstrapList(v.bootstrap, add);
	return c;
}

function bootstrapList(v: unknown, add: Add): string[] {
	if (!Array.isArray(v)) {
		add("dht.bootstrap", "type", "\"dht.bootstrap\" must be a list");
		return [];
	}
	const seen = new Set<string>();
	const out: string[] = [];
	v.forEach((s: unknown, i) => {
		const path = `dht.bootstrap[${i}]`;
		if (typeof s !== "string") return add(path, "type", "entry must be a string");
		let k: string;
		try {
			const b = parseMultiaddr(s);
			dhtBootstrapTarget(b);
			k = toHex(b);
		} catch {
			return add(path, "format", `not a start contact: ${s} (/ip4/<ip>/udp/<port>, optionally /alg-dht/<peer-id>)`);
		}
		if (seen.has(k)) return add(path, "duplicate", "address appears twice in the list");
		seen.add(k);
		out.push(s);
	});
	if (v.length > MAX_DHT_BOOTSTRAP) add("dht.bootstrap", "range", `at most ${MAX_DHT_BOOTSTRAP} start contacts`);
	return out;
}
