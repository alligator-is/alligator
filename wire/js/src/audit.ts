/**
 * Audit-Log (SPEC 9.3, 14.3; PLANUNG 3.6): abgelehnte Aufrufe (403), ungültige Tokens,
 * Verbindungsfehler (5.1) und abgewiesene Verbindungen (9.2, 8.10). Peer-IDs stehen nur
 * pseudonym darin (`BLAKE2s-128(key = log-key, peer-id)`), IP-Adressen werden nach 7
 * Tagen gekürzt, Einträge nach 30 Tagen gelöscht. Das Log hat ein Rate-Limit.
 *
 * Eintrag: CBOR `[zeit-ms, art, peer (16 Byte) / null, ip / null, detail]`.
 * Gleiches Verhalten in go/audit.go und rust/src/audit.rs (vectors/audit.json).
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { blake2s } from "@noble/hashes/blake2.js";
import { decodeSequencePrefix, decodeValue, encodeValue, type Value } from "./cbor.ts";

export const DAY_MS = 86_400_000;
/** Frist für Einträge und Wechsel des log-key (14.3). */
export const AUDIT_KEEP_MS = 30 * DAY_MS;
/** Danach werden IP-Adressen gekürzt (14.3). */
export const AUDIT_IP_MS = 7 * DAY_MS;
/** Rate-Limit: Einträge pro Sekunde (9.3). */
export const DEFAULT_AUDIT_RATE = 100;
/** Einträge im Speicher (für admin.log). */
export const AUDIT_MEMORY = 10_000;

/** forbidden: 403; token: ungültiges Token; conn: Verbindungsfehler; rejected: abgewiesen; dropped: Rate-Limit. */
export type AuditKind = "forbidden" | "token" | "conn" | "rejected" | "dropped";

export type AuditEntry = { time: number; kind: AuditKind; peer: Uint8Array | null; ip: string | null; detail: string };

export type AuditLog = {
	dir?: string;
	rate: number;
	now: () => number;
	/** log-keys mit Beginn ihres Zeitraums, der letzte gilt */
	keys: Array<{ start: number; key: Uint8Array }>;
	entries: AuditEntry[];
	window: number;
	count: number;
	dropped: number;
	lastPrune: number;
	/** für admin.log mit live (11.1): bekommen jeden neuen Eintrag */
	listeners: Set<(e: AuditEntry) => void>;
};

/** Pseudonym einer Peer-ID: BLAKE2s-128 mit dem log-key als Schlüssel (14.3). */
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
		// letzte 32 Bit als IPv4 geschrieben (::ffff:192.0.2.1)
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

/** IPv6 nach RFC 5952: Kleinbuchstaben, ohne führende Nullen, die längste Folge von mindestens zwei Nullgruppen als `::`. */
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
 * Einheitliche Form einer IP-Adresse fürs Log: IPv4 mit Punkten, IPv6 nach RFC 5952,
 * IPv4 in IPv6 (`::ffff:a.b.c.d`) als IPv4, ohne Zone. undefined bei ungültiger Adresse.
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

/** Kürzung nach 14.3: IPv4 auf /24, IPv6 auf /48. Schon gekürzte bleiben gleich. */
export function truncateIp(ip: string): string {
	if (ip.includes("/")) return ip;
	const v4 = ipv4(ip);
	if (v4) return `${v4[0]}.${v4[1]}.${v4[2]}.0/24`;
	const g = ipv6(ip);
	if (!g) return ip;
	return `${formatIpv6([g[0]!, g[1]!, g[2]!, 0, 0, 0, 0, 0])}/48`;
}

export function auditEntryValue(e: AuditEntry): Value {
	return [e.time, e.kind, e.peer, e.ip, e.detail];
}

const KINDS = new Set(["forbidden", "token", "conn", "rejected", "dropped"]);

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
 * Legt das Log an. Mit `dir` liegen die Einträge in Tagesdateien `<dir>/JJJJ-MM-TT`
 * (CBOR-Folge) und die log-keys in `<dir>/keys`. `key` nur für Tests (fester log-key).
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

/** Der gültige log-key; wechselt nach 30 Tagen (14.3). */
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
 * Schreibt einen Eintrag. `peer` ist die echte Peer-ID (wird pseudonymisiert), `ip` eine
 * Adresse in beliebiger Form. Über dem Rate-Limit wird verworfen und gezählt; der erste
 * Eintrag der nächsten Sekunde nennt die Zahl (`dropped`).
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

/** Einträge im Speicher mit `time >= since` (für admin.log, 11.1). */
export function auditEntries(log: AuditLog, since = 0): AuditEntry[] {
	return log.entries.filter((e) => e.time >= since);
}

/**
 * Alle Einträge mit `time >= since` für admin.log (11.1): mit `dir` aus den Tagesdateien
 * (eine Datei mit kaputtem Ende bis zum ersten kaputten Eintrag), sonst aus dem Speicher.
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
 * Wie {@link readAudit}, und danach bekommt `f` jeden neuen Eintrag, bis die zurückgegebene
 * Funktion aufgerufen wird. Lesen und Anmelden geschehen ohne Lücke dazwischen.
 */
export function watchAudit(log: AuditLog, since: number, f: (e: AuditEntry) => void): { entries: AuditEntry[]; stop: () => void } {
	const entries = readAudit(log, since);
	log.listeners.add(f);
	return { entries, stop: () => log.listeners.delete(f) };
}

/**
 * Setzt die Fristen auch dann täglich durch, wenn der Knoten nichts schreibt (14.3): prüft
 * stündlich, ob das letzte Aufräumen 24 h her ist. Hält den Prozess nicht am Leben; die
 * zurückgegebene Funktion hält den Timer an.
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
 * Fristen durchsetzen (14.3): beim Start und mindestens täglich. Liest jede Tagesdatei und
 * schneidet ein kaputtes Ende ab.
 */
export function pruneAudit(log: AuditLog, now: number): void {
	log.lastPrune = now;
	const fix = (e: AuditEntry): AuditEntry | undefined => (now - e.time > AUDIT_KEEP_MS ? undefined : e.ip && now - e.time > AUDIT_IP_MS ? { ...e, ip: truncateIp(e.ip) } : e);
	log.entries = log.entries.flatMap((e) => fix(e) ?? []);
	// log-keys: ein Schlüssel wird gebraucht, bis die Einträge seines Zeitraums weg sind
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
			rmSync(file, { force: true }); // alle Einträge älter als die Frist
			continue;
		}
		let raw: Uint8Array;
		try {
			raw = readFileSync(file);
		} catch {
			continue;
		}
		// Ein kaputtes Ende (Abbruch beim Schreiben) wird abgeschnitten, sonst wären alle
		// späteren Einträge des Tages dahinter unlesbar. Ohne lesbaren Eintrag geht die Datei.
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
