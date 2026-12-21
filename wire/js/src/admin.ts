/**
 * Admin-API, lesender Teil (SPEC 11.1, PLANUNG 3b.1): `admin.status`, `admin.peers` und
 * `admin.log`. Gewöhnliche Anwendungsmethoden; wer sie aufrufen darf, entscheidet der
 * Authorizer (z. B. `right_prefix("admin.")`).
 *
 *   const admin = createAdmin({ peerId, profile, level: 1, audit });
 *   const service = createService([...methoden, ...adminMethods(admin)]);
 *   serveNode(service, { …, onConn: (c) => trackConn(admin, c, "ein") });
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonicalIp, type AuditEntry, auditEntryValue, type AuditLog, watchAudit } from "./audit.ts";
import { addRoot, checkToken, removeRoot, revoke, setAccess, tokenRef, type TokenBundle } from "./authorizer.ts";
import { equalBytes, toHex } from "./bytes.ts";
import { CODE } from "./callstate.ts";
import type { Value } from "./cbor.ts";
import { type AccessFact, accessCode, checkNodeConfig, type NodeConfigFile } from "./config.ts";
import { heldDir, type NodeSetup, removeHeld, saveHeld } from "./node.ts";
import { addRevocation, addRevocationRoot, removeRevocationRoot } from "./revocations.ts";
import { NAME_PATTERN, parseRootIdText, parseTokenText, rootIdText } from "./roots.ts";
import type { Profile } from "./identity.ts";
import { KIND } from "./manifest.ts";
import { callError, openCalls, type RpcConn, type ServiceMethod } from "./rpc.ts";

export const ADMIN_VERSION = "alligator-wire/2";
/** IDs der drei Methoden, wenn der Aufrufer keine anderen wählt. */
export const ADMIN_IDS = { status: 40, peers: 41, log: 42 } as const;
/** So viele Items darf ein Live-Stream höchstens zurückliegen, sonst endet er mit 429. */
export const ADMIN_LIVE_BACKLOG = 1024;

export type PeerRecord = { conn: RpcConn; peer: Uint8Array; address: string; since: number; direction: "ein" | "aus" };

export type AdminState = {
	peerId: Uint8Array;
	profile: Profile;
	level: number;
	started: number;
	now: () => number;
	audit?: AuditLog;
	/** Verbindungen in der Reihenfolge, in der sie dazukamen */
	conns: Map<RpcConn, PeerRecord>;
	/** Live-Streams von admin.peers: neue Verbindung bzw. Ende (`end`) */
	watchers: Set<(r: PeerRecord, end?: number) => void>;
};

export function createAdmin(o: { peerId: Uint8Array; profile: Profile; level: number; audit?: AuditLog; now?: () => number }): AdminState {
	const now = o.now ?? Date.now;
	return { peerId: o.peerId, profile: o.profile, level: o.level, started: now(), now, audit: o.audit, conns: new Map(), watchers: new Set() };
}

/** Adresse `ip:port` (IPv6 in Klammern), IP in der Form aus 9.3. */
export function addressText(ip: string, port: number): string {
	const a = canonicalIp(ip) ?? ip;
	return a.includes(":") ? `[${a}]:${port}` : `${a}:${port}`;
}

/** Nimmt eine fertige Verbindung in `admin.peers` auf; sie fällt beim Schließen heraus. */
export function trackConn(s: AdminState, c: RpcConn, direction: "ein" | "aus"): void {
	if (!c.peer || c.closed) return;
	const socket = c.sc.socket;
	// Lokaler Transport (Named Pipe, Unix-Socket) hat keine IP-Adresse
	const address = socket.remoteAddress === undefined ? "lokal" : addressText(socket.remoteAddress, socket.remotePort ?? 0);
	const r: PeerRecord = { conn: c, peer: c.peer, address, since: s.now(), direction };
	s.conns.set(c, r);
	for (const f of s.watchers) f(r);
	void c.done.then(() => {
		if (!s.conns.delete(c)) return;
		const end = s.now();
		for (const f of s.watchers) f(r, end);
	});
}

/** Ergebnis von admin.status. */
export function adminStatus(s: AdminState): Value {
	return {
		version: ADMIN_VERSION,
		profil: s.profile,
		"metadaten-stufe": s.level,
		"peer-id": s.peerId,
		"laufzeit-s": Math.floor((s.now() - s.started) / 1000),
		verbindungen: s.conns.size,
	};
}

/** Item von admin.peers; `end` nur im Live-Stream, wenn die Verbindung geschlossen ist. */
export function peerValue(r: PeerRecord, end?: number): Value {
	const m: { [key: string]: Value } = {
		"peer-id": r.peer,
		adresse: r.address,
		seit: r.since,
		richtung: r.direction,
		"offene-aufrufe": end === undefined ? openCalls(r.conn) : 0,
	};
	if (end !== undefined) m.ende = end;
	return m;
}

/** Warteschlange eines Live-Streams: der Erzeuger hängt an, der Handler sendet mit Kredit. */
type Feed = { items: Value[]; over: boolean; wake?: () => void };

function push(f: Feed, v: Value): void {
	if (f.items.length >= ADMIN_LIVE_BACKLOG) f.over = true;
	else f.items.push(v);
	f.wake?.();
}

/** Sendet, was kommt, bis der Aufruf abgebrochen wird oder der Empfänger zu langsam ist. */
async function follow(f: Feed, out: (v: Value) => Promise<void>, signal: AbortSignal): Promise<never> {
	for (;;) {
		while (f.items.length > 0) await out(f.items.shift()!);
		if (f.over) throw callError(CODE.tooMany, "Live-Stream zu langsam abgeholt");
		if (signal.aborted) throw callError(CODE.canceled);
		await new Promise<void>((resolve) => {
			f.wake = resolve;
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
		f.wake = undefined;
	}
}

function boolArg(v: Value | undefined): boolean {
	if (typeof v !== "boolean") throw callError(CODE.badRequest, "live muss bool sein");
	return v;
}

const bytesS = (desc: string, opt?: boolean): Value => (opt ? { t: "bytes", opt: true, desc } : { t: "bytes", desc });
const strS = (desc: string): Value => ({ t: "str", desc });
const strs = (desc: string): Value => ({ t: "array", items: { t: "str" }, desc });
const tuple = (...elems: Value[]): Value => ({ t: "tuple", elems });
const NULL: Value = { t: "null" };

/**
 * Beschreibungen und Schemas der Admin-API für `$describe` (SPEC 7.2, 11.1, PLANUNG 3b.4);
 * gleich in Go und Rust (vectors/schema.json). Der Knoten prüft `args` vor dem Handler.
 */
export const ADMIN_DESCRIBE: { [name: string]: { [key: string]: Value } } = {
	"admin.status": { desc: "Zustand des Knotens", args: tuple(), result: { t: "map" } },
	"admin.peers": { desc: "Verbindungen; mit live folgen neue und beendete", args: tuple({ t: "bool", desc: "live" }), item: { t: "map" }, result: { t: "uint" } },
	"admin.log": { desc: "Audit-Log ab since (Zeit in ms); mit live folgen neue Einträge", args: tuple({ t: "uint", desc: "since" }, { t: "bool", desc: "live" }), item: { t: "array" }, result: { t: "uint" } },
	"admin.roots.ls": { desc: "Roots aus node.json", args: tuple(), result: { t: "array", items: { t: "bytes" } } },
	"admin.roots.add": { desc: "Root hinzufügen", args: tuple(bytesS("root-id"), bytesS("root-pq-key", true)), result: NULL },
	"admin.roots.remove": { desc: "Root entfernen", args: tuple(bytesS("root-id")), result: NULL },
	"admin.groups.ls": { desc: "Gruppen mit Methoden und Präfixen", args: tuple(), result: { t: "array", items: tuple({ t: "str" }, { t: "array", items: { t: "str" } }, { t: "array", items: { t: "str" } }) } },
	"admin.groups.set": { desc: "Gruppe setzen (ersetzt sie ganz)", args: tuple(strS("name"), strs("methoden"), strs("präfixe")), result: NULL },
	"admin.groups.remove": { desc: "Gruppe entfernen", args: tuple(strS("name")), result: NULL },
	"admin.tokens.ls": { desc: "eigene Tokens (token-refs)", args: tuple(), result: { t: "array", items: { t: "bytes" } } },
	"admin.tokens.put": { desc: "eigenes Token in Textform hinzufügen", args: tuple(strS("token-text")), result: { t: "bytes" } },
	"admin.tokens.remove": { desc: "eigenes Token entfernen", args: tuple(bytesS("token-ref")), result: NULL },
	"admin.revocations.put": { desc: "Widerruf eintragen", args: tuple(bytesS("eintrag")), result: NULL },
	"admin.privacy.export": { desc: "Auskunft: alles, was der Knoten zu dieser Peer-ID speichert", args: tuple(bytesS("peer-id")), result: { t: "map" } },
	"admin.privacy.delete": { desc: "Löschung: was gelöscht wurde und was bis zum Ende der Frist bleibt", args: tuple(bytesS("peer-id")), result: { t: "map" } },
	"admin.config.get": { desc: "Einstellungen aus node.json mit Standardwerten", args: tuple(), result: { t: "map" } },
	"admin.config.set": {
		desc: "Einstellungen ändern; wirkt nach dem Neustart",
		args: tuple({
			t: "struct",
			fields: {
				mode: { t: "enum", enum: ["open", "closed"], opt: true },
				listen: { t: "array", items: { t: "str" }, opt: true },
				limits: { t: "map", values: { t: "uint" }, opt: true },
				metadata: { t: "uint", opt: true },
				adminRemote: { t: "bool", opt: true },
			},
		}),
		result: NULL,
	},
};

/** Die drei lesenden Methoden der Admin-API. */
export function adminMethods(s: AdminState, ids: { status: number; peers: number; log: number } = ADMIN_IDS): ServiceMethod[] {
	return [
		{
			name: "admin.status",
			describe: ADMIN_DESCRIBE["admin.status"]!,
			id: ids.status,
			handler: (c) => {
				if (c.args.length !== 0) throw callError(CODE.badRequest, "keine Argumente");
				return adminStatus(s);
			},
		},
		{
			name: "admin.peers",
			describe: ADMIN_DESCRIBE["admin.peers"]!,
			id: ids.peers,
			kind: KIND.output,
			stream: async (c, _in, out, signal) => {
				if (c.args.length !== 1) throw callError(CODE.badRequest, "[live]");
				const live = boolArg(c.args[0]);
				const f: Feed = { items: [], over: false };
				const watch = (r: PeerRecord, end?: number) => push(f, peerValue(r, end));
				if (live) s.watchers.add(watch);
				try {
					const now = [...s.conns.values()];
					for (const r of now) await out(peerValue(r));
					if (!live) return now.length;
					return await follow(f, out, signal);
				} finally {
					s.watchers.delete(watch);
				}
			},
		},
		{
			name: "admin.log",
			describe: ADMIN_DESCRIBE["admin.log"]!,
			id: ids.log,
			kind: KIND.output,
			stream: async (c, _in, out, signal) => {
				const [since, liveArg] = c.args;
				if (c.args.length !== 2 || typeof since !== "number" || !Number.isSafeInteger(since) || since < 0) throw callError(CODE.badRequest, "[since, live]");
				const live = boolArg(liveArg);
				if (!s.audit) {
					if (!live) return 0;
					return await follow({ items: [], over: false }, out, signal);
				}
				const f: Feed = { items: [], over: false };
				const w = watchAudit(s.audit, since, (e: AuditEntry) => {
					if (live) push(f, auditEntryValue(e));
				});
				try {
					for (const e of w.entries) await out(auditEntryValue(e));
					if (!live) return w.entries.length;
					return await follow(f, out, signal);
				} finally {
					w.stop();
				}
			},
		},
	];
}

// ---------------------------------------------------------------------------
// Schreibender Teil (PLANUNG 3b.2): Änderungen gehen sofort in den Authorizer und atomar
// in node.json bzw. access.datalog. `admin.roots.*` und `admin.config.set` stehen unter dem
// Übernahme-Schutz (Authorizer: `adminRemote`, nur `right("…")`).

/** IDs der schreibenden Methoden (und `admin.config.get`). */
export const ADMIN_WRITE_IDS = {
	rootsLs: 43,
	rootsAdd: 44,
	rootsRemove: 45,
	groupsLs: 46,
	groupsSet: 47,
	groupsRemove: 48,
	tokensLs: 49,
	tokensPut: 50,
	tokensRemove: 51,
	revocationsPut: 52,
	configGet: 53,
	configSet: 54,
} as const;

/** Schlüssel, die `admin.config.set` ändern darf; Roots und Gruppen haben eigene Methoden. */
export const CONFIG_SET_KEYS = ["mode", "listen", "limits", "metadata", "adminRemote"];

const bad = (msg: string) => callError(CODE.badRequest, msg);

function writeAtomic(file: string, data: string | Uint8Array): void {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	writeFileSync(file + ".tmp", data, { mode: 0o600 });
	renameSync(file + ".tmp", file);
}

/**
 * Ändert node.json: liest die Datei, wendet `f` an, prüft das Ergebnis nach 11.4 und
 * schreibt es über eine temporäre Datei. Gibt die geprüfte Konfiguration zurück.
 */
export function updateNodeJson(path: string, f: (raw: Record<string, unknown>) => void): NodeConfigFile {
	const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	f(raw);
	const { config, issues } = checkNodeConfig(raw);
	if (!config) throw bad(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
	writeAtomic(path, JSON.stringify(raw, null, "\t") + "\n");
	return config;
}

function readConfig(path: string): NodeConfigFile {
	const { config } = checkNodeConfig(JSON.parse(readFileSync(path, "utf8")));
	if (!config) throw callError(CODE.internal, "node.json ungültig");
	return config;
}

/** Ergebnis von admin.config.get: die Einstellungen mit allen Standardwerten. */
export function configValue(c: NodeConfigFile): Value {
	return {
		profile: c.profile,
		mode: c.mode,
		listen: c.listen,
		announce: c.announce,
		roots: c.roots,
		access: c.access,
		limits: { ...c.limits },
		metadata: c.metadata,
		local: c.local,
		adminRemote: c.adminRemote,
		mdns: c.mdns,
		pkarr: c.pkarr,
	};
}

function bytesArg(v: Value | undefined, what: string): Uint8Array {
	if (!(v instanceof Uint8Array)) throw bad(`${what} muss bstr sein`);
	return v;
}

function names(v: Value | undefined, what: string): string[] {
	if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x !== "" && NAME_PATTERN.test(x))) throw bad(`${what}: Liste von Namen (${NAME_PATTERN})`);
	return v as string[];
}

/** Gruppen für admin.groups.ls: `[name, [* methode], [* präfix]]`, nach Namen sortiert. */
export function groupsValue(facts: AccessFact[]): Value {
	const g = new Map<string, { m: string[]; p: string[] }>();
	for (const f of facts) {
		const e = g.get(f.group) ?? { m: [], p: [] };
		(f.kind === "group_right" ? e.m : e.p).push(f.value);
		g.set(f.group, e);
	}
	return [...g.keys()].sort().map((k) => [k, g.get(k)!.m, g.get(k)!.p]);
}

function saveAccess(n: NodeSetup): void {
	const cfg = readConfig(n.path);
	const name = cfg.access ?? "access.datalog";
	const text = n.access.length ? accessCode(n.access) + "\n" : "";
	writeAtomic(join(dirname(n.path), name), text);
	if (cfg.access === null) updateNodeJson(n.path, (raw) => (raw.access = name));
}

/** Die schreibenden Methoden der Admin-API für einen Knoten aus node.json. */
export function adminWriteMethods(n: NodeSetup, ids: Record<keyof typeof ADMIN_WRITE_IDS, number> = ADMIN_WRITE_IDS): ServiceMethod[] {
	const az = n.authorizer;
	const store = n.rpc.revocations;
	const args = (c: { args: Value[] }, k: number, usage: string) => {
		if (c.args.length !== k) throw bad(usage);
		return c.args;
	};
	return [
		{
			name: "admin.roots.ls",
			describe: ADMIN_DESCRIBE["admin.roots.ls"]!,
			id: ids.rootsLs,
			handler: (c) => {
				args(c, 0, "[]");
				return readConfig(n.path).roots.map(parseRootIdText);
			},
		},
		{
			name: "admin.roots.add",
			describe: ADMIN_DESCRIBE["admin.roots.add"]!,
			id: ids.rootsAdd,
			handler: (c) => {
				if (c.args.length < 1 || c.args.length > 2) throw bad("[root-id, ? root-pq-key]");
				const id = bytesArg(c.args[0], "root-id");
				const pqKey = c.args[1] === undefined ? undefined : bytesArg(c.args[1], "root-pq-key");
				let text: string;
				try {
					text = rootIdText(id);
					parseRootIdText(text);
				} catch {
					throw bad("keine gültige Root-ID");
				}
				if (!addRoot(az, id, pqKey)) throw bad("Root passt nicht zum Profil");
				updateNodeJson(n.path, (raw) => {
					const roots = Array.isArray(raw.roots) ? (raw.roots as string[]) : [];
					if (!roots.some((r) => typeof r === "string" && r.toLowerCase() === text)) roots.push(text);
					raw.roots = roots;
				});
				if (pqKey) writeAtomic(join(dirname(n.path), "roots", `${toHex(id)}.pq`), pqKey);
				if (store) revoke(az, addRevocationRoot(store, { rootId: id, rootPqKey: pqKey }));
				if (!n.roots.some((r) => equalBytes(r, id))) n.roots.push(id.slice());
				return null;
			},
		},
		{
			name: "admin.roots.remove",
			describe: ADMIN_DESCRIBE["admin.roots.remove"]!,
			id: ids.rootsRemove,
			handler: (c) => {
				const id = bytesArg(args(c, 1, "[root-id]")[0], "root-id");
				const cfg = readConfig(n.path);
				let text: string;
				try {
					text = rootIdText(id);
					parseRootIdText(text);
				} catch {
					throw bad("keine gültige Root-ID");
				}
				if (!cfg.roots.includes(text)) throw callError(CODE.notFound, "Root nicht in node.json");
				updateNodeJson(n.path, (raw) => (raw.roots = (raw.roots as string[]).filter((r) => r.toLowerCase() !== text)));
				removeRoot(az, id);
				if (store) removeRevocationRoot(store, id);
				n.roots = n.roots.filter((r) => !equalBytes(r, id));
				return null;
			},
		},
		{
			name: "admin.groups.ls",
			describe: ADMIN_DESCRIBE["admin.groups.ls"]!,
			id: ids.groupsLs,
			handler: (c) => {
				args(c, 0, "[]");
				return groupsValue(n.access);
			},
		},
		{
			name: "admin.groups.set",
			describe: ADMIN_DESCRIBE["admin.groups.set"]!,
			id: ids.groupsSet,
			handler: (c) => {
				const [g, m, p] = args(c, 3, "[name, [* methode], [* präfix]]");
				const name = names([g ?? null], "name")[0]!;
				const methods = names(m, "Methoden");
				const prefixes = names(p, "Präfixe");
				if (methods.length + prefixes.length === 0) throw bad("Gruppe ohne Rechte; zum Löschen admin.groups.remove");
				const facts = [
					...n.access.filter((f) => f.group !== name),
					...methods.map((value) => ({ kind: "group_right" as const, group: name, value })),
					...prefixes.map((value) => ({ kind: "group_prefix" as const, group: name, value })),
				];
				n.access.splice(0, n.access.length, ...facts);
				saveAccess(n);
				setAccess(az, n.access);
				return null;
			},
		},
		{
			name: "admin.groups.remove",
			describe: ADMIN_DESCRIBE["admin.groups.remove"]!,
			id: ids.groupsRemove,
			handler: (c) => {
				const [g] = args(c, 1, "[name]");
				if (!n.access.some((f) => f.group === g)) throw callError(CODE.notFound, "Gruppe unbekannt");
				const facts = n.access.filter((f) => f.group !== g);
				n.access.splice(0, n.access.length, ...facts);
				saveAccess(n);
				setAccess(az, n.access);
				return null;
			},
		},
		{
			name: "admin.tokens.ls",
			describe: ADMIN_DESCRIBE["admin.tokens.ls"]!,
			id: ids.tokensLs,
			handler: (c) => {
				args(c, 0, "[]");
				return n.held.map((b) => tokenRef(b.token)).sort((a, b) => (toHex(a) < toHex(b) ? -1 : 1));
			},
		},
		{
			name: "admin.tokens.put",
			describe: ADMIN_DESCRIBE["admin.tokens.put"]!,
			id: ids.tokensPut,
			handler: (c) => {
				const [t] = args(c, 1, "[token-text]");
				if (typeof t !== "string") throw bad("token-text muss tstr sein");
				let b: TokenBundle;
				try {
					b = parseTokenText(t);
				} catch {
					throw bad("Textform des Tokens ungültig");
				}
				const r = checkToken(az, n.identity.peerId, b);
				if (r !== "ok") throw bad(`Token abgelehnt: ${r}`);
				const ref = tokenRef(b.token);
				if (!n.held.some((x) => equalBytes(tokenRef(x.token), ref))) {
					saveHeld(heldDir(n.path), b);
					n.held.push(b);
				}
				return ref;
			},
		},
		{
			name: "admin.tokens.remove",
			describe: ADMIN_DESCRIBE["admin.tokens.remove"]!,
			id: ids.tokensRemove,
			handler: (c) => {
				const ref = bytesArg(args(c, 1, "[token-ref]")[0], "token-ref");
				const i = n.held.findIndex((x) => equalBytes(tokenRef(x.token), ref));
				if (i < 0) throw callError(CODE.notFound, "Token unbekannt");
				n.held.splice(i, 1);
				removeHeld(heldDir(n.path), ref);
				return null;
			},
		},
		{
			name: "admin.revocations.put",
			describe: ADMIN_DESCRIBE["admin.revocations.put"]!,
			id: ids.revocationsPut,
			handler: (c) => {
				const entry = bytesArg(args(c, 1, "[eintrag]")[0], "eintrag");
				if (!store) throw callError(CODE.internal, "kein Widerrufs-Speicher");
				const r = addRevocation(store, entry);
				if (r.result === "ok") revoke(az, [r.revocation!.revocationId]);
				else if (r.result !== "known") throw bad(`Widerruf abgelehnt: ${r.result}`);
				return null;
			},
		},
		{
			name: "admin.config.get",
			describe: ADMIN_DESCRIBE["admin.config.get"]!,
			id: ids.configGet,
			handler: (c) => {
				args(c, 0, "[]");
				return configValue(readConfig(n.path));
			},
		},
		{
			name: "admin.config.set",
			describe: ADMIN_DESCRIBE["admin.config.set"]!,
			id: ids.configSet,
			handler: (c) => {
				const [m] = args(c, 1, "[{* tstr => any}]");
				if (m === null || typeof m !== "object" || Array.isArray(m) || m instanceof Uint8Array || m instanceof Map) throw bad("Argument muss eine Map sein");
				const set = m as { [key: string]: Value };
				for (const k of Object.keys(set)) if (!CONFIG_SET_KEYS.includes(k)) throw bad(`„${k}“ lässt sich hier nicht ändern`);
				updateNodeJson(n.path, (raw) => {
					for (const [k, v] of Object.entries(set)) {
						if (k === "limits" && v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)) {
							const old = raw.limits !== null && typeof raw.limits === "object" ? (raw.limits as Record<string, unknown>) : {};
							raw.limits = { ...old, ...jsonOf(v) as Record<string, unknown> };
						} else raw[k] = jsonOf(v);
					}
				});
				return null;
			},
		},
	];
}

/** CBOR-Wert als JSON-Wert (für node.json); Bytes sind nicht erlaubt. */
function jsonOf(v: Value): unknown {
	if (v instanceof Uint8Array || v instanceof Map) throw bad("Bytes und Maps mit anderen Schlüsseln sind nicht erlaubt");
	if (typeof v === "bigint") return Number(v);
	if (Array.isArray(v)) return v.map(jsonOf);
	if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, jsonOf(x)]));
	return v;
}
