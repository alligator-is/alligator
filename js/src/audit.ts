/**
 * Audit log (SPEC 9.3, 14.3; PLANUNG 3.6, LF): denied calls (403), invalid tokens, connection
 * errors (5.1) and rejected connections (9.2, 8.10). Peer IDs appear only as pseudonyms
 * (`BLAKE2s-128(key = log-key, peer-id)`). Entries are deleted after 30 days, IP addresses in
 * them truncated after 7; `"log"` in node.json changes both. The log has a rate limit and takes
 * at most 16 MiB a day.
 *
 * Entry: CBOR `[time-ms, kind, peer (16 bytes) / null, ip / null, detail]` (audit-entry.ts),
 * stored in daily files (audit-days.ts). Same behaviour in go/audit.go and rust/src/audit.rs
 * (vectors/audit.json).
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { type AuditDays, type AuditPeriods, appendDay, DAY_MS, dayName, listDays, openDays, pruneDays, readDay, replaceFile } from "./audit-days.ts";
import { type AuditEntry, type AuditKind, auditPseudonym, canonicalIp, truncateIp } from "./audit-entry.ts";
import { decodeValue, encodeValue, isUint } from "./cbor.ts";
import { LOG_IP_DAYS, LOG_KEEP_DAYS } from "./config-log.ts";
import { installRpcParts } from "./rpc.ts";

export * from "./audit-entry.ts";
export { AUDIT_MEMORY, DAY_MS } from "./audit-days.ts";

/** The log-key rotates after this time (14.3). */
export const AUDIT_KEY_MS = 30 * DAY_MS;
/** Rate limit: entries per second (9.3). */
export const DEFAULT_AUDIT_RATE = 100;
/** The log takes at most this many bytes a day (UTC); after that entries are only counted (9.2). */
export const AUDIT_DAY_BYTES = 16 * 1024 * 1024;

/**
 * Audit log of a node: daily files in `dir` (or memory only), retention periods, limits per
 * second and day, log-keys for the pseudonyms, the latest `AUDIT_MEMORY` entries and the
 * listeners of `admin.log`.
 */
export type AuditLog = {
	dir?: string;
	rate: number;
	dayBytes: number;
	/** how long entries and the whole IP addresses in them stay, in ms */
	periods: AuditPeriods;
	now: () => number;
	/** log-keys with the start of their period; the last one is current */
	keys: Array<{ start: number; key: Uint8Array }>;
	days: AuditDays;
	window: number;
	count: number;
	dropped: number;
	lastPrune: number;
	/** for admin.log with live (11.1): receive every new entry */
	listeners: Set<(e: AuditEntry) => void>;
};

function saveKeys(log: AuditLog): void {
	if (log.dir) replaceFile(join(log.dir, "keys"), encodeValue(log.keys.map((k) => [k.start, k.key])));
}

function loadKeys(dir: string): Array<{ start: number; key: Uint8Array }> {
	try {
		const v = decodeValue(readFileSync(join(dir, "keys")));
		if (!Array.isArray(v)) return [];
		return v.flatMap((k) => (Array.isArray(k) && isUint(k[0]) && k[1] instanceof Uint8Array && k[1].length === 32 ? [{ start: k[0], key: k[1] }] : []));
	} catch {
		return [];
	}
}

/**
 * Creates the log and enforces the retention periods. With `dir`, entries are stored in daily
 * files `<dir>/YYYY-MM-DD` (CBOR sequence) and the log-keys in `<dir>/keys`. `keepDays` and
 * `ipDays` are `"log"` of node.json (11.4); `rate`, `dayBytes` and `key` (fixed log-key) are
 * for tests.
 */
export function createAuditLog(o: { dir?: string; keepDays?: number; ipDays?: number; rate?: number; dayBytes?: number; now?: () => number; key?: Uint8Array } = {}): AuditLog {
	const now = o.now ?? Date.now;
	if (o.dir) mkdirSync(o.dir, { recursive: true, mode: 0o700 });
	const keepDays = o.keepDays ?? LOG_KEEP_DAYS;
	const log: AuditLog = {
		dir: o.dir,
		rate: o.rate ?? DEFAULT_AUDIT_RATE,
		dayBytes: o.dayBytes ?? AUDIT_DAY_BYTES,
		periods: { keepMs: keepDays * DAY_MS, ipMs: (o.ipDays ?? Math.min(LOG_IP_DAYS, keepDays)) * DAY_MS },
		now,
		keys: o.dir ? loadKeys(o.dir) : [],
		days: openDays(o.dir),
		window: 0,
		count: 0,
		dropped: 0,
		lastPrune: 0,
		listeners: new Set(),
	};
	if (o.key) {
		log.keys = [{ start: now(), key: o.key.slice() }];
		saveKeys(log);
	}
	pruneAudit(log, now());
	return log;
}

/** The current log-key; rotates after 30 days (14.3). */
function currentKey(log: AuditLog, now: number): Uint8Array {
	const last = log.keys.at(-1);
	if (last && now - last.start < AUDIT_KEY_MS) return last.key;
	const k = { start: now, key: new Uint8Array(randomBytes(32)) };
	log.keys.push(k);
	saveKeys(log);
	return k.key;
}

/** Stores an entry and tells the listeners; false if the day is full or the file cannot be written. */
function store(log: AuditLog, e: AuditEntry): boolean {
	if (!appendDay(log.days, e, log.dayBytes)) return false;
	for (const f of log.listeners) f(e);
	return true;
}

/**
 * Writes an entry. `peer` is the real peer ID (gets pseudonymized), `ip` an address in any form.
 * Above the limits (per second and per day) entries are dropped and counted; the first entry of
 * a later second that has room states the count (`dropped`).
 */
export function audit(log: AuditLog, kind: Exclude<AuditKind, "dropped">, o: { peer?: Uint8Array; ip?: string; detail: string }, now = log.now()): "ok" | "dropped" {
	if (now - log.lastPrune >= DAY_MS) pruneAudit(log, now);
	if (now - log.window >= 1000) {
		log.window = now;
		log.count = 0;
		if (log.dropped > 0 && store(log, { time: now, kind: "dropped", peer: null, ip: null, detail: String(log.dropped) })) log.dropped = 0;
	}
	if (log.count >= log.rate) {
		log.dropped++;
		return "dropped";
	}
	log.count++;
	const peer = o.peer ? auditPseudonym(currentKey(log, now), o.peer) : null;
	const ip = (o.ip && canonicalIp(o.ip)) ?? null;
	if (store(log, { time: now, kind, peer, ip: ip && log.periods.ipMs === 0 ? truncateIp(ip) : ip, detail: o.detail })) return "ok";
	log.dropped++;
	return "dropped";
}

/** In-memory entries with `time >= since` (for admin.log, 11.1). */
export function auditEntries(log: AuditLog, since = 0): AuditEntry[] {
	return log.days.entries.filter((e) => e.time >= since);
}

/**
 * The days with entries from the day of `since` on, ascending, to read them one after the other
 * with {@link readAuditDay}; empty without a folder ({@link auditEntries} has them all then).
 */
export function auditDays(log: AuditLog, since = 0): string[] {
	return listDays(log.days, since);
}

/** The entries of one day with `time >= since`; a file with a broken tail up to the first broken entry. */
export function readAuditDay(log: AuditLog, day: string, since = 0): AuditEntry[] {
	return log.dir ? readDay(log.days, day, since) : [];
}

/**
 * All entries with `time >= since` at once: with `dir` from the daily files, otherwise from
 * memory. With a long retention period this is a lot; {@link auditDays} goes day by day.
 */
export function readAudit(log: AuditLog, since = 0): AuditEntry[] {
	if (!log.dir) return auditEntries(log, since);
	return auditDays(log, since).flatMap((day) => readAuditDay(log, day, since));
}

/**
 * The entries with `time >= since` for admin.log (11.1), and afterwards `f` receives every new
 * entry until `stop` is called, without a gap in between. `last` holds the entries of the latest
 * day; those of the `days` before it are still to be read with {@link readAuditDay}.
 */
export function watchAudit(log: AuditLog, since: number, f: (e: AuditEntry) => void): { days: string[]; last: AuditEntry[]; stop: () => void } {
	const days = auditDays(log, since);
	const latest = days.pop();
	const last = latest === undefined ? (log.dir ? [] : auditEntries(log, since)) : readAuditDay(log, latest, since);
	log.listeners.add(f);
	return { days, last, stop: () => log.listeners.delete(f) };
}

/**
 * Enforces the retention periods daily even when the node writes nothing (14.3): checks
 * hourly whether the last cleanup was 24 h ago. Does not keep the process alive; the
 * returned function stops the timer.
 */
export function startAuditTimer(log: AuditLog): () => void {
	const t = setInterval(() => {
		const now = log.now();
		if (now - log.lastPrune >= DAY_MS) pruneAudit(log, now);
	}, 3_600_000);
	t.unref();
	return () => clearInterval(t);
}

/**
 * Enforces the retention periods (14.3): at start and at least daily. Reads only the daily files
 * in which something is due, one after the other, and cuts off a broken tail.
 */
export function pruneAudit(log: AuditLog, now: number): void {
	log.lastPrune = now;
	// log-keys: a key is needed until the entries of its period are gone
	const keep = log.keys.filter((_, i) => i === log.keys.length - 1 || now - log.keys[i + 1]!.start <= log.periods.keepMs);
	if (keep.length !== log.keys.length) {
		log.keys = keep;
		saveKeys(log);
	}
	pruneDays(log.days, now, log.periods);
}

// the call layer writes the log only through here (WS21)
installRpcParts({ audit: { audit } });
