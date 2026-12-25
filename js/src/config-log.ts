/**
 * `"log"` in node.json (SPEC 11.4, 13.3, PLANUNG LF1, LF10): how long the audit log keeps its entries
 * and the whole IP addresses in them, and whether it also has every access. `node.ts` starts the log with it. Same rules as
 * go/config_log.go and rust/src/config_log.rs.
 */
import { checkInt, isObject } from "./config-values.ts";
import type { IssueCode } from "./config.ts";

/** Days an entry of the audit log stays without `keepDays`. */
export const LOG_KEEP_DAYS = 30;
/** Days the IP addresses in the audit log stay whole without `ipDays`. */
export const LOG_IP_DAYS = 7;
/** At most this many days for both. */
export const MAX_LOG_DAYS = 730;

/** The checked form of `"log"` in node.json; missing entries have their default. */
export type LogConfig = {
	/** Days an entry stays, 1 to 730. */
	keepDays: number;
	/**
	 * Days until the IP address of an entry is truncated, at most `keepDays`; 0 = truncated
	 * already when written. Default 7, or `keepDays` if that is less.
	 */
	ipDays: number;
	/** Also write down every admitted connection and accepted call (9.3); default `false`. */
	access: boolean;
};

const KEYS = ["keepDays", "ipDays", "access"];

type Add = (path: string, code: IssueCode, message: string) => void;

/** Reads `"log"`: an object, every entry optional (LF1). */
export function logConfig(v: unknown, add: Add): LogConfig {
	const c: LogConfig = { keepDays: LOG_KEEP_DAYS, ipDays: LOG_IP_DAYS, access: false };
	if (v === undefined) return c;
	if (!isObject(v)) {
		add("log", "type", "\"log\" must be an object");
		return c;
	}
	const days = (key: "keepDays" | "ipDays", min: number): boolean => {
		const x = v[key];
		if (x === undefined) return true;
		const code = checkInt(x, min, MAX_LOG_DAYS);
		if (code) add(`log.${key}`, code, `"log.${key}" must be an integer from ${min} to ${MAX_LOG_DAYS}`);
		else c[key] = x as number;
		return !code;
	};
	for (const k of Object.keys(v)) if (!KEYS.includes(k)) add(`log.${k}`, "unknown", `unknown key "${k}"`);
	if (typeof v.access === "boolean") c.access = v.access;
	else if (v.access !== undefined) add("log.access", "type", "\"log.access\" must be true or false");
	const ok = [days("keepDays", 1), days("ipDays", 0)].every((x) => x);
	if (v.ipDays === undefined) c.ipDays = Math.min(LOG_IP_DAYS, c.keepDays);
	else if (ok && c.ipDays > c.keepDays) add("log.ipDays", "conflict", "\"log.ipDays\" must not be larger than \"log.keepDays\"");
	return c;
}
