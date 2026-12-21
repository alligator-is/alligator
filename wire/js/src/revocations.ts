/**
 * Widerrufe verteilen (SPEC 8.8; PLANUNG 3.5): Speicher pro Root für signierte Einträge,
 * Antworten auf `$revocations` und das, was ein Knoten beim Abfragen braucht. Gleiches
 * Verhalten wie go/revocations.go und rust/src/revocations.rs (vectors/revocation.json).
 *
 * - Ein Eintrag wird vor dem Speichern vollständig geprüft (`verifyRevocation`). Ergebnis:
 *   `ok`, `known` (diese `seq` liegt schon vor), `expired` (`bis` vorbei; nicht gespeichert,
 *   aber `maxSeq` steigt), `root` (Root nicht konfiguriert), `invalid`.
 * - `maxSeq` ist die höchste je gesehene `seq` eines Roots, auch nach dem Löschen
 *   abgelaufener Einträge; sie ist das Ergebnis von `$revocations` und das `since` der
 *   nächsten Abfrage.
 * - Mit Ordner: eine Datei pro Root (`revocations/<root-id hex>`, CBOR
 *   `[maxSeq, [* eintrag]]`), atomar geschrieben. Beim Laden wird jeder Eintrag wieder
 *   geprüft; der Speicher ist nicht vertrauenswürdig.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { equalBytes, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { revocationEntryPayload, verifyRevocation, type Revocation } from "./roots.ts";

/** Abfrageintervall pro Root (SPEC 8.8: mindestens alle 15 min). */
export const REVOCATION_POLL_MS = 15 * 60_000;

export type RevocationResult = "ok" | "known" | "expired" | "root" | "invalid";

export type RevocationRoot = {
	rootId: Uint8Array;
	rootPqKey?: Uint8Array;
	maxSeq: number;
	/** seq → Eintrag */
	entries: Map<number, { entry: Uint8Array; r: Revocation }>;
	/** letzte begonnene Abfrage (ms), für die Abfrage höchstens einmal pro Intervall */
	lastPoll: number;
	polling: boolean;
};

export type RevocationStore = {
	dir?: string;
	pollMs: number;
	roots: Map<string, RevocationRoot>;
};

export type RevocationRootConfig = { rootId: Uint8Array; rootPqKey?: Uint8Array };

const nowSecs = (now: Date) => Math.floor(now.getTime() / 1000);
const expired = (r: Revocation, now: Date) => r.bis !== 0 && r.bis < nowSecs(now);

/** Legt den Speicher für die konfigurierten Roots an; mit `dir` werden vorhandene Dateien geladen und geprüft. */
export function createRevocationStore(roots: RevocationRootConfig[], o: { dir?: string; pollMs?: number; now?: Date } = {}): RevocationStore {
	const s: RevocationStore = { dir: o.dir, pollMs: o.pollMs ?? REVOCATION_POLL_MS, roots: new Map() };
	for (const r of roots) s.roots.set(toHex(r.rootId), { rootId: r.rootId, rootPqKey: r.rootPqKey, maxSeq: 0, entries: new Map(), lastPoll: 0, polling: false });
	if (!o.dir) return s;
	mkdirSync(o.dir, { recursive: true });
	const now = o.now ?? new Date();
	for (const root of s.roots.values()) loadRoot(o.dir, root, now);
	return s;
}

function loadRoot(dir: string, root: RevocationRoot, now: Date): void {
	let v: Value;
	try {
		v = decodeValue(readFileSync(join(dir, toHex(root.rootId))));
	} catch {
		return; // fehlt oder kaputt: leer anfangen
	}
	if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== "number" || !Array.isArray(v[1])) return;
	root.maxSeq = v[0];
	for (const e of v[1]) if (e instanceof Uint8Array) addToRoot(root, e, now);
}

/**
 * Nimmt einen Root auf (admin.roots.add) und lädt seine Datei, falls vorhanden (11.4:
 * Dateien entfernter Roots bleiben liegen). Gibt die gespeicherten Revocation-IDs zurück.
 */
export function addRevocationRoot(s: RevocationStore, r: RevocationRootConfig, now = new Date()): Uint8Array[] {
	const key = toHex(r.rootId);
	if (s.roots.has(key)) return [];
	const root: RevocationRoot = { rootId: r.rootId.slice(), rootPqKey: r.rootPqKey, maxSeq: 0, entries: new Map(), lastPoll: 0, polling: false };
	s.roots.set(key, root);
	if (s.dir) loadRoot(s.dir, root, now);
	return [...root.entries.values()].map((e) => e.r.revocationId);
}

/** Vergisst einen Root (admin.roots.remove); seine Datei bleibt liegen (11.4). */
export function removeRevocationRoot(s: RevocationStore, rootId: Uint8Array): void {
	s.roots.delete(toHex(rootId));
}

function addToRoot(root: RevocationRoot, entry: Uint8Array, now: Date): { result: RevocationResult; revocation?: Revocation } {
	let r: Revocation;
	try {
		r = verifyRevocation(entry, root.rootId, root.rootPqKey);
	} catch {
		return { result: "invalid" };
	}
	if (root.entries.has(r.seq)) return { result: "known", revocation: r };
	root.maxSeq = Math.max(root.maxSeq, r.seq);
	if (expired(r, now)) return { result: "expired", revocation: r };
	root.entries.set(r.seq, { entry: entry.slice(), r });
	return { result: "ok", revocation: r };
}

function save(s: RevocationStore, root: RevocationRoot): void {
	if (!s.dir) return;
	const entries = [...root.entries.keys()].sort((a, b) => a - b).map((k) => root.entries.get(k)!.entry);
	const file = join(s.dir, toHex(root.rootId));
	writeFileSync(`${file}.tmp`, encodeValue([root.maxSeq, entries]));
	renameSync(`${file}.tmp`, file);
}

/** Prüft und speichert einen Eintrag. Bei `ok` gehört die Revocation-ID in den Authorizer. */
export function addRevocation(s: RevocationStore, entry: Uint8Array, now = new Date()): { result: RevocationResult; revocation?: Revocation } {
	const p = revocationEntryPayload(entry);
	if (!p) return { result: "invalid" };
	const root = s.roots.get(toHex(p.rootId));
	if (!root) return { result: "root" };
	const before = root.maxSeq;
	const res = addToRoot(root, entry, now);
	if (res.result === "ok" || root.maxSeq !== before) save(s, root);
	return res;
}

/** Alle gespeicherten Revocation-IDs (für den Authorizer beim Start). */
export function revokedIds(s: RevocationStore): Uint8Array[] {
	return [...s.roots.values()].flatMap((root) => [...root.entries.values()].map((e) => e.r.revocationId));
}

/**
 * Antwort auf `$revocations(root-id, since)`: Einträge mit `seq > since`, aufsteigend, und
 * `maxSeq`. Unbekannter Root: keine Einträge und `maxSeq` null, damit der Abfragende einen
 * anderen Peer fragt.
 */
export function revocationsSince(s: RevocationStore, rootId: Uint8Array, since: number): { entries: Uint8Array[]; maxSeq: number | null } {
	const root = s.roots.get(toHex(rootId));
	if (!root || !equalBytes(root.rootId, rootId)) return { entries: [], maxSeq: null };
	const seqs = [...root.entries.keys()].filter((q) => q > since).sort((a, b) => a - b);
	return { entries: seqs.map((q) => root.entries.get(q)!.entry), maxSeq: root.maxSeq };
}

/** Löscht abgelaufene Einträge (`bis` vorbei, nicht 0; SPEC 8.8, 14.3). Gibt die Zahl zurück. */
export function pruneRevocations(s: RevocationStore, now = new Date()): number {
	let n = 0;
	for (const root of s.roots.values()) {
		const before = root.entries.size;
		for (const [q, e] of root.entries) if (expired(e.r, now)) root.entries.delete(q);
		if (root.entries.size !== before) {
			n += before - root.entries.size;
			save(s, root);
		}
	}
	return n;
}
