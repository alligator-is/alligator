/**
 * The daily files of the audit log (SPEC 9.3, 11.4, 13.3, PLANUNG LF5, LF6): `<dir>/YYYY-MM-DD`
 * (UTC) with the entries as a CBOR sequence. A day takes a limited number of bytes. Reading and
 * cleaning up go file by file, and a day whose IP addresses are all truncated is not read again:
 * `<dir>/truncated` names the last one. `audit.ts` keeps the log. Same in go/audit_days.go and
 * rust/src/audit_days.rs.
 */
import { appendFileSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AuditEntry, auditEntryFromValue, auditEntryValue, truncateIp } from "./audit-entry.ts";
import { decodeSequencePrefix, encodeValue } from "./cbor.ts";

/** One day in milliseconds. */
export const DAY_MS = 86_400_000;
/** Entries kept in memory (for admin.log without a folder). */
export const AUDIT_MEMORY = 10_000;

/** File with the last day whose IP addresses are all truncated. */
const TRUNCATED = "truncated";

/** Where entries go: daily files in `dir`, or only the memory. */
export type AuditDays = {
	dir?: string;
	/** the latest entries, at most `AUDIT_MEMORY` */
	entries: AuditEntry[];
	/** the day written last and its bytes */
	day: string;
	bytes: number;
	/** every day up to this one is truncated; "" = none */
	truncated: string;
};

/** The retention periods in ms (13.3). */
export type AuditPeriods = { keepMs: number; ipMs: number };

/** Name of the daily file for a time, `YYYY-MM-DD` in UTC. */
export function dayName(t: number): string {
	return new Date(Math.floor(Math.max(0, t) / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
}

const dayStart = (name: string): number => Date.parse(name + "T00:00:00Z");

/** Whether a file has the name of a day that exists. */
function isDayName(name: string): boolean {
	const start = /^\d{4}-\d{2}-\d{2}$/.test(name) ? dayStart(name) : NaN;
	return !Number.isNaN(start) && dayName(start) === name;
}

/** Opens the daily files in `dir` (the folder exists), or an empty memory. */
export function openDays(dir: string | undefined): AuditDays {
	return { dir, entries: [], day: "", bytes: 0, truncated: dir ? readTruncated(dir) : "" };
}

function readTruncated(dir: string): string {
	try {
		const name = readFileSync(join(dir, TRUNCATED), "utf8").trim();
		return isDayName(name) ? name : "";
	} catch {
		return ""; // none yet: every day is read once
	}
}

/** Writes a file next to it and renames it; false if that failed. */
export function replaceFile(file: string, data: Uint8Array | string): boolean {
	try {
		writeFileSync(file + ".tmp", data, { mode: 0o600 });
		renameSync(file + ".tmp", file);
		return true;
	} catch {
		return false; // errors of the log never stop the node (9.3)
	}
}

function setTruncated(d: AuditDays, name: string): void {
	if (d.truncated === name) return;
	d.truncated = name;
	if (d.dir) replaceFile(join(d.dir, TRUNCATED), name + "\n");
}

/**
 * Appends an entry to the file of its day; false if the day has no room for it below `max` bytes
 * or it cannot be written. After the first entry without room the day is full.
 */
export function appendDay(d: AuditDays, e: AuditEntry, max: number): boolean {
	const day = dayName(e.time);
	if (d.day !== day) {
		d.day = day;
		d.bytes = d.dir ? sizeOf(join(d.dir, day)) : 0;
	}
	const b = encodeValue(auditEntryValue(e));
	if (d.bytes + b.length > max) {
		d.bytes = max;
		return false;
	}
	if (d.dir) {
		// a clock that was set back: this day has whole addresses again
		if (day <= d.truncated) setTruncated(d, dayName(dayStart(day) - DAY_MS));
		try {
			appendFileSync(join(d.dir, day), b, { mode: 0o600 });
		} catch {
			cutBack(join(d.dir, day), d.bytes);
			return false;
		}
	}
	d.bytes += b.length;
	d.entries.push(e);
	if (d.entries.length > AUDIT_MEMORY) d.entries.splice(0, d.entries.length - AUDIT_MEMORY);
	return true;
}

/** After a write that failed half way: without the half entry, behind it nothing would be readable. */
function cutBack(file: string, bytes: number): void {
	try {
		truncateSync(file, bytes);
	} catch {
		// nothing was written
	}
}

function sizeOf(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

/** Names of the daily files from the day of `since` on, ascending; empty without a folder. */
export function listDays(d: AuditDays, since: number): string[] {
	if (!d.dir) return [];
	const first = dayName(since);
	try {
		return readdirSync(d.dir)
			.filter((n) => isDayName(n) && n >= first)
			.sort();
	} catch {
		return [];
	}
}

/** Entries of one day with `time >= since`; a file with a broken end up to the first broken entry. */
export function readDay(d: AuditDays, day: string, since: number): AuditEntry[] {
	let raw: Uint8Array;
	try {
		raw = readFileSync(join(d.dir!, day));
	} catch {
		return [];
	}
	return entriesOf(raw).filter((e) => e.time >= since);
}

function entriesOf(raw: Uint8Array): AuditEntry[] {
	return decodeSequencePrefix(raw).flatMap((v) => auditEntryFromValue(v) ?? []);
}

/** The entry as it may stay at `now`: `undefined` once it is too old, with a truncated IP address when due. */
function kept(e: AuditEntry, now: number, p: AuditPeriods): AuditEntry | undefined {
	if (now - e.time > p.keepMs) return undefined;
	return e.ip && now - e.time > p.ipMs ? { ...e, ip: truncateIp(e.ip) } : e;
}

/**
 * Enforces the retention periods (13.3), file by file. A day that is too old as a whole is
 * deleted without reading it. Only these days are read: today and yesterday (a broken end is cut
 * off), those with IP addresses to truncate, and the one whose first entries are too old.
 */
export function pruneDays(d: AuditDays, now: number, p: AuditPeriods): void {
	d.entries = d.entries.flatMap((e) => kept(e, now, p) ?? []);
	if (!d.dir) return;
	const yesterday = dayName(now - DAY_MS);
	let done = d.truncated;
	let ok = true;
	for (const name of listDays(d, 0)) {
		const file = join(d.dir, name);
		const start = dayStart(name);
		if (now - (start + DAY_MS) > p.keepMs) {
			try {
				rmSync(file, { force: true });
			} catch {
				// in use: the next cleanup tries again
			}
			continue;
		}
		const due = (name > d.truncated && now - start > p.ipMs) || now - start > p.keepMs;
		if (!due && name < yesterday) continue;
		ok = rewriteDay(file, now, p) && ok;
		// all of its entries are older than the period of the IP addresses: never read it again
		if (ok && name > done && now - (start + DAY_MS) > p.ipMs) done = name;
		if (name === d.day) d.day = ""; // its size may have changed
	}
	setTruncated(d, done);
}

/**
 * Writes a daily file anew without what is too old and without a broken end (a write that was
 * aborted), behind which all later entries of the day would be unreadable. Without a readable
 * entry the file goes. False if that failed.
 */
function rewriteDay(file: string, now: number, p: AuditPeriods): boolean {
	try {
		const raw = readFileSync(file);
		const out = Buffer.concat(entriesOf(raw).flatMap((e) => {
			const k = kept(e, now, p);
			return k ? [encodeValue(auditEntryValue(k))] : [];
		}));
		if (out.length === 0) rmSync(file, { force: true });
		else if (!out.equals(raw)) return replaceFile(file, out);
		return true;
	} catch {
		return false;
	}
}
