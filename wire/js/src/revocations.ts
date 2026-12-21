/**
 * Widerrufe verteilen (SPEC 8.8; PLANUNG 3.5): Speicher pro Root für signierte Einträge,
 * Antworten auf `$revocations` und das, was ein Knoten beim Abfragen braucht. Gleiches
 * Verhalten wie go/revocations.go und rust/src/revocations.rs (vectors/revocation.json).
 *
 * - Ein Eintrag wird vor dem Speichern vollständig geprüft (`verifyRevocation`). Ergebnis:
 *   `ok`, `known` (diese `seq` liegt schon vor), `expired` (`bis` vorbei; nicht gespeichert,
 *   aber `maxSeq` steigt), `root` (Root nicht konfiguriert), `invalid`.
 * - `maxSeq` ist die höchste je gesehene `seq` eines Roots, auch nach dem Löschen
 *   abgelaufener Einträge; sie ist das Ergebnis von `$revocations`.
 * - `gapless` ist die höchste `seq`, bis zu der der Knoten jede kennt (gespeichert,
 *   abgelaufen oder schon gelöscht); sie ist das `since` der nächsten Abfrage. So holt er
 *   eine `seq`, die vor einer niedrigeren ankam, beim nächsten Mal nach (8.8: `seq` steigt
 *   pro Root um genau 1).
 * - Mit Ordner: eine Datei pro Root (`revocations/<root-id hex>`, CBOR
 *   `[maxSeq, [* eintrag], gapless]`), atomar geschrieben. Beim Laden wird jeder Eintrag wieder
 *   geprüft; der Speicher ist nicht vertrauenswürdig.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { equalBytes, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";
import { blake2s } from "@noble/hashes/blake2.js";
import { revocationEntryPayload, rootIdProfile, verifyRevocation, type Revocation } from "./roots.ts";

/** Abfrageintervall pro Root (SPEC 8.8: mindestens alle 15 min). */
export const REVOCATION_POLL_MS = 15 * 60_000;

export type RevocationResult = "ok" | "known" | "expired" | "root" | "invalid";

export type RevocationRoot = {
	rootId: Uint8Array;
	rootPqKey?: Uint8Array;
	maxSeq: number;
	/** höchste seq, bis zu der jede bekannt ist; `since` der nächsten Abfrage (8.8) */
	gapless: number;
	/** bekannte seqs über `gapless` ohne gespeicherten Eintrag (abgelaufen, gelöscht) */
	seen: Set<number>;
	/** seq → Eintrag */
	entries: Map<number, { entry: Uint8Array; r: Revocation }>;
	/** letzte begonnene Abfrage (ms), für die Abfrage höchstens einmal pro Intervall */
	lastPoll: number;
	polling: boolean;
	/**
	 * Einträge aus der Datei eines pq-Roots, solange sein ML-DSA-Schlüssel fehlt (11.4); sie
	 * werden geprüft, sobald er bekannt ist. Bis dahin bleibt die Datei, wie sie ist.
	 */
	pending?: { entries: Uint8Array[]; maxSeq: number; gapless: number };
};

export type RevocationStore = {
	dir?: string;
	pollMs: number;
	roots: Map<string, RevocationRoot>;
	/** gelernte ML-DSA-Schlüssel als `<root-id hex>.pq` dorthin schreiben (11.4) */
	keysDir?: string;
};

/** pq-Root ohne ML-DSA-Schlüssel: seine Widerrufe lassen sich nicht prüfen. */
const waitsForKey = (r: RevocationRoot) => !r.rootPqKey && rootIdProfile(r.rootId) === "pq";

/** Prüft `root-pq-key` gegen den Hash in der hybriden Root-ID (8.11). */
export function rootPqKeyMatches(rootId: Uint8Array, key: Uint8Array): boolean {
	return rootIdProfile(rootId) === "pq" && rootId.length === 68 && key.length === 1952 && equalBytes(blake2s(key), rootId.subarray(36));
}

/** Liest `roots/<root-id hex>.pq` für die pq-Roots (11.4); passt eine Datei nicht zum Hash, wird sie übergangen. */
export function loadRootPqKeys(dir: string, roots: Uint8Array[]): Map<string, Uint8Array> {
	const out = new Map<string, Uint8Array>();
	for (const id of roots) {
		if (rootIdProfile(id) !== "pq") continue;
		try {
			const k = new Uint8Array(readFileSync(join(dir, `${toHex(id)}.pq`)));
			if (rootPqKeyMatches(id, k)) out.set(toHex(id), k);
		} catch {
			// keine Datei
		}
	}
	return out;
}

export type RevocationRootConfig = { rootId: Uint8Array; rootPqKey?: Uint8Array };

const nowSecs = (now: Date) => Math.floor(now.getTime() / 1000);
const expired = (r: Revocation, now: Date) => r.bis !== 0 && r.bis < nowSecs(now);

/**
 * Übernimmt ML-DSA-65-Schlüssel, die der Speicher noch nicht kennt (Profil `pq`), etwa aus dem
 * Authorizer, der sie mit dem ersten gültigen Token gelernt hat (8.11), speichert sie in
 * `keysDir` und prüft die wartenden Einträge aus der Datei. Gibt deren Revocation-IDs zurück;
 * der Aufrufer gibt sie dem Authorizer.
 */
export function learnRootPqKeys(s: RevocationStore, keyOf: (rootId: Uint8Array) => Uint8Array | undefined, now = new Date()): Uint8Array[] {
	const ids: Uint8Array[] = [];
	for (const root of s.roots.values()) {
		if (!waitsForKey(root)) continue;
		const k = keyOf(root.rootId);
		if (!k || !rootPqKeyMatches(root.rootId, k)) continue;
		root.rootPqKey = k;
		if (s.keysDir) {
			mkdirSync(s.keysDir, { recursive: true });
			const file = join(s.keysDir, `${toHex(root.rootId)}.pq`);
			writeFileSync(`${file}.tmp`, k);
			renameSync(`${file}.tmp`, file);
		}
		const p = root.pending;
		root.pending = undefined;
		if (!p) continue;
		root.maxSeq = Math.max(root.maxSeq, p.maxSeq);
		root.gapless = Math.max(root.gapless, p.gapless);
		for (const e of p.entries) {
			const r = addToRoot(root, e, now);
			if (r.result === "ok") ids.push(r.revocation!.revocationId);
		}
	}
	return ids;
}

/** Legt den Speicher für die konfigurierten Roots an; mit `dir` werden vorhandene Dateien geladen und geprüft. */
export function createRevocationStore(roots: RevocationRootConfig[], o: { dir?: string; pollMs?: number; now?: Date } = {}): RevocationStore {
	const s: RevocationStore = { dir: o.dir, pollMs: o.pollMs ?? REVOCATION_POLL_MS, roots: new Map() };
	for (const r of roots) s.roots.set(toHex(r.rootId), newRoot(r));
	if (!o.dir) return s;
	mkdirSync(o.dir, { recursive: true });
	const now = o.now ?? new Date();
	for (const root of s.roots.values()) loadRoot(o.dir, root, now);
	return s;
}

function newRoot(r: RevocationRootConfig): RevocationRoot {
	return { rootId: r.rootId.slice(), rootPqKey: r.rootPqKey, maxSeq: 0, gapless: 0, seen: new Set(), entries: new Map(), lastPoll: 0, polling: false };
}

/** `gapless` so weit heben, wie die seqs darüber lückenlos bekannt sind. */
function advance(root: RevocationRoot): void {
	for (;;) {
		const q = root.gapless + 1;
		if (root.seen.delete(q) || root.entries.has(q)) root.gapless = q;
		else return;
	}
}

/** Merkt sich eine bekannte seq ohne gespeicherten Eintrag. */
function sawSeq(root: RevocationRoot, q: number): void {
	if (q > root.gapless) root.seen.add(q);
}

function loadRoot(dir: string, root: RevocationRoot, now: Date): void {
	let v: Value;
	try {
		v = decodeValue(readFileSync(join(dir, toHex(root.rootId))));
	} catch {
		return; // fehlt oder kaputt: leer anfangen
	}
	// [maxSeq, [* eintrag], gapless]; ohne gapless (ältere Dateien) wird ab 0 nachgeholt
	if (!Array.isArray(v) || (v.length !== 2 && v.length !== 3) || typeof v[0] !== "number" || !Array.isArray(v[1])) return;
	const gapless = typeof v[2] === "number" && v[2] <= v[0] ? v[2] : 0;
	if (waitsForKey(root)) {
		root.pending = { entries: v[1].filter((e): e is Uint8Array => e instanceof Uint8Array), maxSeq: v[0], gapless };
		return;
	}
	root.maxSeq = v[0];
	root.gapless = gapless;
	for (const e of v[1]) if (e instanceof Uint8Array) addToRoot(root, e, now);
	advance(root);
}

/**
 * Nimmt einen Root auf (admin.roots.add) und lädt seine Datei, falls vorhanden (11.4:
 * Dateien entfernter Roots bleiben liegen). Gibt die gespeicherten Revocation-IDs zurück.
 */
export function addRevocationRoot(s: RevocationStore, r: RevocationRootConfig, now = new Date()): Uint8Array[] {
	const key = toHex(r.rootId);
	if (s.roots.has(key)) return [];
	const root = newRoot(r);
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
	if (expired(r, now)) {
		sawSeq(root, r.seq);
		advance(root);
		return { result: "expired", revocation: r };
	}
	root.entries.set(r.seq, { entry: entry.slice(), r });
	advance(root);
	return { result: "ok", revocation: r };
}

function save(s: RevocationStore, root: RevocationRoot): void {
	if (!s.dir || waitsForKey(root)) return; // ohne Schlüssel bleibt die Datei, wie sie ist (11.4)
	const entries = [...root.entries.keys()].sort((a, b) => a - b).map((k) => root.entries.get(k)!.entry);
	const file = join(s.dir, toHex(root.rootId));
	writeFileSync(`${file}.tmp`, encodeValue([root.maxSeq, entries, root.gapless]));
	renameSync(`${file}.tmp`, file);
}

/** Prüft und speichert einen Eintrag. Bei `ok` gehört die Revocation-ID in den Authorizer. */
export function addRevocation(s: RevocationStore, entry: Uint8Array, now = new Date()): { result: RevocationResult; revocation?: Revocation } {
	const p = revocationEntryPayload(entry);
	if (!p) return { result: "invalid" };
	const root = s.roots.get(toHex(p.rootId));
	// unbekannt, oder pq-Root ohne ML-DSA-Schlüssel: nicht prüfbar (11.4)
	if (!root || waitsForKey(root)) return { result: "root" };
	const before = [root.maxSeq, root.gapless];
	const res = addToRoot(root, entry, now);
	if (res.result === "ok" || root.maxSeq !== before[0] || root.gapless !== before[1]) save(s, root);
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

/** Höchste lückenlos bekannte seq eines Roots: `since` der nächsten Abfrage (8.8); unbekannt: null. */
export function revocationsGapless(s: RevocationStore, rootId: Uint8Array): number | null {
	const root = s.roots.get(toHex(rootId));
	return root && equalBytes(root.rootId, rootId) ? root.gapless : null;
}

/** Löscht abgelaufene Einträge (`bis` vorbei, nicht 0; SPEC 8.8, 14.3). Gibt die Zahl zurück. */
export function pruneRevocations(s: RevocationStore, now = new Date()): number {
	let n = 0;
	for (const root of s.roots.values()) {
		const before = root.entries.size;
		for (const [q, e] of root.entries)
			if (expired(e.r, now)) {
				root.entries.delete(q);
				sawSeq(root, q);
			}
		if (root.entries.size !== before) {
			n += before - root.entries.size;
			save(s, root);
		}
	}
	return n;
}
