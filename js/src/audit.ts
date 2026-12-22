/**
 * Audit log (SPEC 9.3, 14.3; PLANUNG 3.6): denied calls (403), invalid tokens,
 * connection errors (5.1) and rejected connections (9.2, 8.10). Peer IDs appear only
 * as pseudonyms (`BLAKE2s-128(key = log-key, peer-id)`), IP addresses are truncated after 7
 * days, entries deleted after 30 days. The log has a rate limit.
 *
 * Entry: CBOR `[time-ms, kind, peer (16 bytes) / null, ip / null, detail]`.
 * Same behaviour in go/audit.go and rust/src/audit.rs (vectors/audit.json).
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { blake2s } from "@noble/hashes/blake2.js";
import { decodeSequencePrefix, decodeValue, encodeValue, type Value } from "./cbor.ts";
import { installRpcParts } from "./rpc.ts";

/** One day in milliseconds. */
export const DAY_MS = 86_400_000;
/** Retention period for entries and rotation of the log-key (14.3). */
export const AUDIT_KEEP_MS = 30 * DAY_MS;
/** After this, IP addresses are truncated (14.3). */
export const AUDIT_IP_MS = 7 * DAY_MS;
/** Rate limit: entries per second (9.3). */
export const DEFAULT_AUDIT_RATE = 100;
/** Entries kept in memory (for admin.log). */
export const AUDIT_MEMORY = 10_000;

/** forbidden: 403; token: invalid token; conn: connection error; rejected: rejected; invite: redemption of an invitation (EL19); dropped: rate limit. */
export type AuditKind = "forbidden" | "token" | "conn" | "rejected" | "invite" | "dropped";

/**
 * An entry of the audit log: time (Unix time in ms), kind, the peer's pseudonym
 * (16 bytes) or `null`, the canonical IP address (truncated after 7 days) or `null`, and
 * a detail text.
 */
export type AuditEntry = { time: number; kind: AuditKind; peer: Uint8Array | null; ip: string | null; detail: string };

/**
 * Audit log of a node: daily files in `dir` (or memory only), rate limit per second,
 * log-keys for the pseudonyms, the latest `AUDIT_MEMORY` entries and the listeners of
 * `admin.log`.
 */
export type AuditLog = {
	dir?: string;
	rate: number;
	now: () => number;
	/** log-keys with the start of their period; the last one is current */
	keys: Array<{ start: number; key: Uint8Array }>;
	entries: AuditEntry[];
	window: number;
	count: number;
	dropped: number;
	lastPrune: number;
	/** for admin.log with live (11.1): receive every new entry */
	listeners: Set<(e: AuditEntry) => void>;
};

/** Pseudonym of a peer ID: BLAKE2s-128 keyed with the log-key (14.3). */
export function auditPseudonym(key: Uint8Array, peerId: Uint8Array): Uint8Array {
	return blake2s(peerId, { key, dkLen: 16 });
}

function ipv4(s: string): number[] | undefined {
	const p = s.split(".");
	if (p.length !== 4 || !p.every((x) => /^(0|[1-9]\d{0,2})$/.test(x) && Number(x) <= 255)) return undefined;
	return p.map(Number);
}

function ipv6(s: string): number[] | undefined {
	if (s.includes(".")) {
		// last 32 bits written as IPv4 (::ffff:192.0.2.1)
		const c = s.lastIndexOf(":");
		const v4 = ipv4(s.slice(c + 1));
		if (!v4) return undefined;
		s = `${s.slice(0, c + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
	}
	const parts = s.split("::");
	if (parts.length > 2) return undefined;
	const group = (x: string) => (x === "" ? [] : x.split(":"));
	const h = group(parts[0]!);
	const t = group(parts[1] ?? "");
	if (![...h, ...t].every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return undefined;
	const n = h.length + t.length;
	if (parts.length === 1 ? n !== 8 : n > 7) return undefined;
	return [...h, ...Array<string>(8 - n).fill("0"), ...t].map((x) => parseInt(x, 16));
}

/** IPv6 per RFC 5952: lowercase, no leading zeros, the longest run of at least two zero groups as `::`. */
export function formatIpv6(g: number[]): string {
	let best = -1;
	let len = 0;
	for (let i = 0; i < 8; ) {
		if (g[i] !== 0) {
			i++;
			continue;
		}
		let j = i;
		while (j < 8 && g[j] === 0) j++;
		if (j - i > len && j - i >= 2) [best, len] = [i, j - i];
		i = j;
	}
	const hex = (a: number[]) => a.map((x) => x.toString(16)).join(":");
	return best < 0 ? hex(g) : `${hex(g.slice(0, best))}::${hex(g.slice(best + len))}`;
}

/**
 * Canonical form of an IP address for the log: IPv4 dotted, IPv6 per RFC 5952,
 * IPv4 in IPv6 (`::ffff:a.b.c.d`) as IPv4, without zone. undefined for an invalid address.
 */
export function canonicalIp(address: string): string | undefined {
	const a = address.replace(/%.*$/, "");
	const v4 = ipv4(a);
	if (v4) return v4.join(".");
	const g = a.includes(":") ? ipv6(a) : undefined;
	if (!g) return undefined;
	if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join(".");
	return formatIpv6(g);
}

/** Truncation per 14.3: IPv4 to /24, IPv6 to /48. Already truncated ones stay the same. */
export function truncateIp(ip: string): string {
	if (ip.includes("/")) return ip;
	const v4 = ipv4(ip);
	if (v4) return `${v4[0]}.${v4[1]}.${v4[2]}.0/24`;
	const g = ipv6(ip);
	if (!g) return ip;
	return `${formatIpv6([g[0]!, g[1]!, g[2]!, 0, 0, 0, 0, 0])}/48`;
}

/** Entry as CBOR value `[time-ms, kind, peer / null, ip / null, detail]`, as stored in the daily files. */
export function auditEntryValue(e: AuditEntry): Value {
	return [e.time, e.kind, e.peer, e.ip, e.detail];
}

const KINDS = new Set(["forbidden", "token", "conn", "rejected", "invite", "dropped"]);

/** Reads an entry from its CBOR value; `undefined` if the value is not a valid entry. */
export function auditEntryFromValue(v: Value): AuditEntry | undefined {
	if (!Array.isArray(v) || v.length !== 5) return undefined;
	const [time, kind, peer, ip, detail] = v;
	if (typeof time !== "number" || !Number.isSafeInteger(time) || time < 0 || typeof kind !== "string" || !KINDS.has(kind)) return undefined;
	if (!(peer === null || (peer instanceof Uint8Array && peer.length === 16)) || !(ip === null || typeof ip === "string") || typeof detail !== "string") return undefined;
	return { time, kind: kind as AuditKind, peer, ip, detail };
}

function dayName(t: number): string {
	return new Date(t - (t % DAY_MS)).toISOString().slice(0, 10);
}

function saveKeys(log: AuditLog): void {
	if (!log.dir) return;
	const file = join(log.dir, "keys");
	writeFileSync(file + ".tmp", encodeValue(log.keys.map((k) => [k.start, k.key])), { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

function loadKeys(dir: string): Array<{ start: number; key: Uint8Array }> {
	try {
		const v = decodeValue(readFileSync(join(dir, "keys")));
		if (!Array.isArray(v)) return [];
		return v.flatMap((k) => (Array.isArray(k) && typeof k[0] === "number" && k[1] instanceof Uint8Array && k[1].length === 32 ? [{ start: k[0], key: k[1] }] : []));
	} catch {
		return [];
	}
}

/**
 * Creates the log. With `dir`, entries are stored in daily files `<dir>/YYYY-MM-DD`
 * (CBOR sequence) and the log-keys in `<dir>/keys`. `key` only for tests (fixed log-key).
 */
export function createAuditLog(o: { dir?: string; rate?: number; now?: () => number; key?: Uint8Array } = {}): AuditLog {
	const now = o.now ?? Date.now;
	if (o.dir) mkdirSync(o.dir, { recursive: true, mode: 0o700 });
	const log: AuditLog = { dir: o.dir, rate: o.rate ?? DEFAULT_AUDIT_RATE, now, keys: o.dir ? loadKeys(o.dir) : [], entries: [], window: 0, count: 0, dropped: 0, lastPrune: 0, listeners: new Set() };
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
	if (last && now - last.start < AUDIT_KEEP_MS) return last.key;
	const k = { start: now, key: new Uint8Array(randomBytes(32)) };
	log.keys.push(k);
	saveKeys(log);
	return k.key;
}

function store(log: AuditLog, e: AuditEntry): void {
	log.entries.push(e);
	if (log.entries.length > AUDIT_MEMORY) log.entries.splice(0, log.entries.length - AUDIT_MEMORY);
	if (log.dir) appendFileSync(join(log.dir, dayName(e.time)), encodeValue(auditEntryValue(e)), { mode: 0o600 });
	for (const f of log.listeners) f(e);
}

/**
 * Writes an entry. `peer` is the real peer ID (gets pseudonymized), `ip` an
 * address in any form. Above the rate limit entries are dropped and counted; the first
 * entry of the next second states the count (`dropped`).
 */
export function audit(log: AuditLog, kind: Exclude<AuditKind, "dropped">, o: { peer?: Uint8Array; ip?: string; detail: string }, now = log.now()): "ok" | "dropped" {
	if (now - log.lastPrune >= DAY_MS) pruneAudit(log, now);
	if (now - log.window >= 1000) {
		log.window = now;
		log.count = 0;
		if (log.dropped > 0) {
			store(log, { time: now, kind: "dropped", peer: null, ip: null, detail: String(log.dropped) });
			log.dropped = 0;
		}
	}
	if (log.count >= log.rate) {
		log.dropped++;
		return "dropped";
	}
	log.count++;
	const peer = o.peer ? auditPseudonym(currentKey(log, now), o.peer) : null;
	store(log, { time: now, kind, peer, ip: (o.ip && canonicalIp(o.ip)) ?? null, detail: o.detail });
	return "ok";
}

/** In-memory entries with `time >= since` (for admin.log, 11.1). */
export function auditEntries(log: AuditLog, since = 0): AuditEntry[] {
	return log.entries.filter((e) => e.time >= since);
}

/**
 * All entries with `time >= since` for admin.log (11.1): with `dir` from the daily files
 * (a file with a broken tail up to the first broken entry), otherwise from memory.
 */
export function readAudit(log: AuditLog, since = 0): AuditEntry[] {
	if (!log.dir) return auditEntries(log, since);
	const first = dayName(Math.max(0, since));
	const days = readdirSync(log.dir)
		.filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n) && n >= first)
		.sort();
	const out: AuditEntry[] = [];
	for (const name of days) {
		let b: Uint8Array;
		try {
			b = readFileSync(join(log.dir, name));
		} catch {
			continue;
		}
		for (const v of decodeSequencePrefix(b)) {
			const e = auditEntryFromValue(v);
			if (e && e.time >= since) out.push(e);
		}
	}
	return out;
}

/**
 * Like {@link readAudit}, and afterwards `f` receives every new entry until the returned
 * function is called. Reading and subscribing happen without a gap in between.
 */
export function watchAudit(log: AuditLog, since: number, f: (e: AuditEntry) => void): { entries: AuditEntry[]; stop: () => void } {
	const entries = readAudit(log, since);
	log.listeners.add(f);
	return { entries, stop: () => log.listeners.delete(f) };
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
 * Enforces the retention periods (14.3): at start and at least daily. Reads every daily file and
 * cuts off a broken tail.
 */
export function pruneAudit(log: AuditLog, now: number): void {
	log.lastPrune = now;
	const fix = (e: AuditEntry): AuditEntry | undefined => (now - e.time > AUDIT_KEEP_MS ? undefined : e.ip && now - e.time > AUDIT_IP_MS ? { ...e, ip: truncateIp(e.ip) } : e);
	log.entries = log.entries.flatMap((e) => fix(e) ?? []);
	// log-keys: a key is needed until the entries of its period are gone
	const keep = log.keys.filter((k, i) => i === log.keys.length - 1 || now - (log.keys[i + 1]!.start) <= AUDIT_KEEP_MS);
	if (keep.length !== log.keys.length) {
		log.keys = keep;
		saveKeys(log);
	}
	if (!log.dir) return;
	for (const name of readdirSync(log.dir)) {
		if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue;
		const day = Date.parse(name + "T00:00:00Z");
		const file = join(log.dir, name);
		if (now - (day + DAY_MS) > AUDIT_KEEP_MS) {
			rmSync(file, { force: true }); // all entries older than the retention period
			continue;
		}
		let raw: Uint8Array;
		try {
			raw = readFileSync(file);
		} catch {
			continue;
		}
		// A broken tail (write aborted) is cut off, otherwise all later entries of the day
		// behind it would be unreadable. Without a readable entry the file is removed.
		const out: Uint8Array[] = [];
		for (const v of decodeSequencePrefix(raw)) {
			const e = auditEntryFromValue(v);
			const f = e && fix(e);
			if (f) out.push(encodeValue(auditEntryValue(f)));
		}
		const data = Buffer.concat(out);
		if (out.length === 0) rmSync(file, { force: true });
		else if (!data.equals(raw)) {
			writeFileSync(file + ".tmp", data, { mode: 0o600 });
			renameSync(file + ".tmp", file);
		}
	}
}

// the call layer writes the log only through here (WS21)
installRpcParts({ audit: { audit } });
