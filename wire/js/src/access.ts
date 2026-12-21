/**
 * Zugang (SPEC 8.7, 8.10; PLANUNG 3.4): Token-Speicher auf der Platte, Zulassung von Peers
 * und die Daten, die die Aufrufschicht (rpc.ts) dafür braucht. Nur Daten und Funktionen.
 *
 * - Der **Speicher** hält vorgelegte Tokens unter ihrer `token-ref` (`tokens/<ref>`, CBOR
 *   `[token-bytes, ? siegel, ? root-pq-key]`), höchstens `max` Einträge; die am längsten
 *   nicht benutzten fallen weg. Ohne Ordner nur im Speicher.
 * - Der **Zugang** gehört zum Knoten und gilt für alle Verbindungen: Authorizer, Modus,
 *   Speicher und die Zahl der Verbindungen pro Peer (Tokens gelten pro Peer, 8.5).
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Authorizer, removePeer, type TokenBundle, tokenRef } from "./authorizer.ts";
import { equalBytes, fromHex, toHex } from "./bytes.ts";
import { decodeValue, encodeValue, type Value } from "./cbor.ts";

/** Obergrenze des Token-Caches (SPEC 9.2). */
export const DEFAULT_TOKEN_STORE_SIZE = 10_000;
/** Zeit bis zur Zulassung im geschlossenen Modus (SPEC 8.10, 9.2). */
export const DEFAULT_ADMISSION_MS = 10_000;

export type TokenStore = {
	dir?: string;
	max: number;
	/** Refs in der Reihenfolge der Benutzung (älteste zuerst); Wert nur ohne Ordner. */
	entries: Map<string, Uint8Array | null>;
};

/** `[token-bytes, ? siegel, ? root-pq-key]` wie bei `$token` (7.1, 8.11). */
export function bundleValue(b: TokenBundle): Value {
	const v: Value[] = [b.token];
	if (b.seal) v.push(b.seal);
	if (b.seal && b.rootPqKey) v.push(b.rootPqKey);
	return v;
}

/** Liest die Antwort von `$token`; `undefined`, wenn sie nicht passt. */
export function bundleFromValue(v: Value): TokenBundle | undefined {
	if (!Array.isArray(v) || v.length < 1 || v.length > 3 || !v.every((x) => x instanceof Uint8Array)) return undefined;
	const [token, seal, rootPqKey] = v as Uint8Array[];
	return { token: token!, ...(seal ? { seal } : {}), ...(rootPqKey ? { rootPqKey } : {}) };
}

/** Legt einen Speicher an; mit `dir` werden vorhandene Dateien nach Alter eingelesen. */
export function createTokenStore(dir?: string, max = DEFAULT_TOKEN_STORE_SIZE): TokenStore {
	const s: TokenStore = { dir, max, entries: new Map() };
	if (dir) {
		mkdirSync(dir, { recursive: true });
		const files = readdirSync(dir)
			.filter((f) => /^[0-9a-f]{32}$/.test(f))
			.map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
			.sort((a, b) => a.t - b.t);
		for (const { f } of files) s.entries.set(f, null);
		trim(s);
	}
	return s;
}

function trim(s: TokenStore): void {
	for (const ref of s.entries.keys()) {
		if (s.entries.size <= s.max) break;
		s.entries.delete(ref);
		if (s.dir) rmSync(join(s.dir, ref), { force: true });
	}
}

/** Token unter `ref`; prüft den Hash (8.7). Ein kaputter Eintrag wird entfernt. */
export function storeGet(s: TokenStore, ref: Uint8Array): TokenBundle | undefined {
	const key = toHex(ref);
	if (!s.entries.has(key)) return undefined;
	let raw = s.entries.get(key) ?? undefined;
	try {
		if (s.dir) raw = readFileSync(join(s.dir, key));
		const b = raw && bundleFromValue(decodeValue(raw));
		if (b && equalBytes(tokenRef(b.token), ref)) {
			s.entries.delete(key);
			s.entries.set(key, s.dir ? null : raw!);
			return b;
		}
	} catch {
		// fehlt oder kaputt: wie nicht vorhanden
	}
	s.entries.delete(key);
	if (s.dir) rmSync(join(s.dir, key), { force: true });
	return undefined;
}

/** Speichert ein geprüftes Token (atomar über eine temporäre Datei). */
export function storePut(s: TokenStore, b: TokenBundle): void {
	const key = toHex(tokenRef(b.token));
	const raw = encodeValue(bundleValue(b));
	if (s.dir) {
		const tmp = join(s.dir, `${key}.tmp`);
		writeFileSync(tmp, raw);
		renameSync(tmp, join(s.dir, key));
	}
	s.entries.delete(key);
	s.entries.set(key, s.dir ? null : raw);
	trim(s);
}

/**
 * Alle lesbaren Tokens im Speicher mit ihrer Ref, ohne die Reihenfolge der Benutzung zu
 * ändern (Auskunft, 14.4). Kaputte Einträge werden übersprungen.
 */
export function storeEntries(s: TokenStore): Array<{ ref: Uint8Array; bundle: TokenBundle }> {
	const out: Array<{ ref: Uint8Array; bundle: TokenBundle }> = [];
	for (const [key, mem] of s.entries) {
		try {
			const raw = s.dir ? readFileSync(join(s.dir, key)) : mem;
			const b = raw && bundleFromValue(decodeValue(raw));
			const ref = fromHex(key);
			if (b && equalBytes(tokenRef(b.token), ref)) out.push({ ref, bundle: b });
		} catch {
			// fehlt oder kaputt
		}
	}
	return out;
}

/** Entfernt ein Token aus dem Speicher (Löschung, 14.4); `false`, wenn es fehlte. */
export function storeRemove(s: TokenStore, ref: Uint8Array): boolean {
	const key = toHex(ref);
	if (!s.entries.delete(key)) return false;
	if (s.dir) rmSync(join(s.dir, key), { force: true });
	return true;
}

export type AccessMode = "closed" | "open";

export type Access = {
	authorizer: Authorizer;
	mode: AccessMode;
	store: TokenStore;
	admissionMs: number;
	/** offene Verbindungen pro Peer (hex) */
	conns: Map<string, number>;
};

export function createAccess(authorizer: Authorizer, o: { mode?: AccessMode; store?: TokenStore; admissionMs?: number } = {}): Access {
	return { authorizer, mode: o.mode ?? "closed", store: o.store ?? createTokenStore(), admissionMs: o.admissionMs ?? DEFAULT_ADMISSION_MS, conns: new Map() };
}

/** Eine Verbindung des Peers ist offen. */
export function accessOpened(a: Access, peer: Uint8Array): void {
	const k = toHex(peer);
	a.conns.set(k, (a.conns.get(k) ?? 0) + 1);
}

/** Eine Verbindung ist zu; mit der letzten fallen die Tokens des Peers weg (8.5). */
export function accessClosed(a: Access, peer: Uint8Array): void {
	const k = toHex(peer);
	const n = (a.conns.get(k) ?? 1) - 1;
	if (n > 0) a.conns.set(k, n);
	else {
		a.conns.delete(k);
		removePeer(a.authorizer, fromHex(k));
	}
}

/** `token-ref`s für das HELLO aus eigenen Tokens. */
export function tokenRefsOf(bundles: TokenBundle[]): Uint8Array[] {
	return bundles.map((b) => tokenRef(b.token));
}
