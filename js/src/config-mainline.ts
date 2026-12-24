/**
 * `"mainline"` in node.json (SPEC 2.5, 11.4, PLANUNG DH21): whether the node uses the public
 * Mainline DHT, and the first nodes it asks there. `mainline-node.ts` starts it with them. Same
 * rules as go/config_mainline.go and rust/src/config_mainline.rs.
 */
import { checkInt, isHostPort, isObject } from "./config-values.ts";
import type { IssueCode } from "./config.ts";

/** Start contacts without `bootstrap`: public ones, run by others. */
export const MAINLINE_BOOTSTRAP: readonly string[] = ["router.bittorrent.com:6881", "dht.transmissionbt.com:6881", "dht.libtorrent.org:25401"];
/** At most this many start contacts. */
export const MAX_MAINLINE_BOOTSTRAP = 8;

/** Fewer characters of `appKey` can be guessed (PLANUNG AK8). */
export const APP_KEY_MIN = 20;

/**
 * Is `appKey` short enough to guess? Then the key in Mainline hides the node only from those who do
 * not know its peer ID (DQ11). A long one that is public, e.g. in an app, is no better.
 */
export const isWeakAppKey = (appKey: string): boolean => [...appKey].length < APP_KEY_MIN;

/**
 * The checked form of `"mainline"` in node.json, where it is `false` (default), `true` (all
 * defaults) or an object without `on`; missing entries have their default.
 */
export type MainlineConfig = {
	on: boolean;
	/** Start contacts, `host:port` with a DNS name or an IPv4 address. */
	bootstrap: string[];
	/** UDP port of the node; `null` = any. */
	port: number | null;
};

type Add = (path: string, code: IssueCode, message: string) => void;

/** Reads `"mainline"`: `false`, `true` or an object (DH21). */
export function mainlineConfig(v: unknown, add: Add): MainlineConfig {
	const c: MainlineConfig = { on: false, bootstrap: [...MAINLINE_BOOTSTRAP], port: null };
	if (v === undefined) return c;
	if (typeof v === "boolean") return { ...c, on: v };
	if (!isObject(v)) {
		add("mainline", "type", "\"mainline\" must be true, false or an object");
		return c;
	}
	for (const k of Object.keys(v)) if (k !== "bootstrap" && k !== "port") add(`mainline.${k}`, "unknown", `unknown key "${k}"`);
	c.on = true;
	if (v.port !== undefined && v.port !== null) {
		const code = checkInt(v.port, 1, 65535);
		if (code) add("mainline.port", code, "\"mainline.port\" must be null or an integer from 1 to 65535");
		else c.port = v.port as number;
	}
	if (v.bootstrap !== undefined) c.bootstrap = bootstrapList(v.bootstrap, add);
	return c;
}

function bootstrapList(v: unknown, add: Add): string[] {
	if (!Array.isArray(v)) {
		add("mainline.bootstrap", "type", "\"mainline.bootstrap\" must be a list");
		return [];
	}
	const out: string[] = [];
	v.forEach((s: unknown, i) => {
		const path = `mainline.bootstrap[${i}]`;
		if (typeof s !== "string") add(path, "type", "entry must be a string");
		else if (!isHostPort(s)) add(path, "format", "entry must be <host>:<port> with a DNS name or an IPv4 address");
		else if (out.includes(s)) add(path, "duplicate", "start contact twice");
		else out.push(s);
	});
	if (v.length > MAX_MAINLINE_BOOTSTRAP) add("mainline.bootstrap", "range", `at most ${MAX_MAINLINE_BOOTSTRAP} start contacts`);
	return out;
}
