/**
 * Konfiguration eines Knotens (PLANUNG 3.2): `node.json` und `access.datalog`.
 *
 * Die Prüfung ist in TS, Go und Rust gleich und wird mit `vectors/config.json` verglichen:
 * unbekannte Schlüssel sind Fehler, fehlende optionale Werte bekommen die Empfehlungen aus
 * SPEC 9.2, und alle Fehler werden auf einmal gemeldet (sortiert nach Pfad).
 */
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fromHex, toHex } from "./bytes.ts";
import { wireError } from "./errors.ts";
import { MAX_METADATA_LEVEL } from "./hello.ts";
import type { Profile } from "./identity.ts";
import { dialTarget, parseMultiaddr } from "./multiaddr.ts";
import { NAME_PATTERN, parseRootIdText, rootIdProfile, rootIdText } from "./roots.ts";

export type NodeLimits = {
	connections: number;
	connectionsPerPeer: number;
	connectionsPerIp: number;
	handshakes: number;
	handshakeRate: number;
	idleTimeoutS: number;
	inboundCalls: number;
	bufferedBytes: number;
	tokensPerPeer: number;
	tokenSize: number;
	tokenBlocks: number;
	datalogFacts: number;
	datalogIterations: number;
	datalogTimeMs: number;
	/** Frist bis zur Zulassung im geschlossenen Modus (8.10), Sekunden. */
	admissionS: number;
};

export type NodeConfigFile = {
	v: 1;
	/** Pfad der Seed-Datei, relativ zur Konfiguration. */
	seed: string;
	appKey: string;
	profile: Profile;
	/** Multiaddr-Text, z. B. `/ip4/0.0.0.0/tcp/4100`. */
	listen: string[];
	/**
	 * Adressen des eigenen Records (SPEC 2, 11.4), Multiaddr-Text, höchstens 16; `null` = die
	 * öffentlichen Adressen aus `listen`.
	 */
	announce: string[] | null;
	/** Root-IDs in Textform (klein). */
	roots: string[];
	mode: "closed" | "open";
	/** Pfad von `access.datalog`, relativ zur Konfiguration; `null` = keine lokalen Facts. */
	access: string | null;
	limits: NodeLimits;
	/** Metadaten-Stufe 0–2 (5.3), Bits 0–1 der Features im HELLO; Standard 1. */
	metadata: number;
	/**
	 * Lokaler Transport (11.4): `null` = Standardadresse, ein Pfad (relativ zu node.json; unter
	 * Windows eine Named Pipe `\\.\pipe\…`) oder `false` = abgeschaltet.
	 */
	local: string | false | null;
	/** Übernahme-Schutz (11.1): `admin.roots.*` und `admin.config.set` auch über das Netz. */
	adminRemote: boolean;
	/** mDNS im LAN (SPEC 2): auf Fragen nach der verdeckten ID antworten. Standard `true`. */
	mdns: boolean;
	/** pkarr-Relays (SPEC 2): dort das verschlüsselte Ticket veröffentlichen; `[]` = aus (Standard, 14.2). */
	pkarr: string[];
};

/** Standard, Minimum und Maximum jeder Grenze (Standard = Empfehlung aus SPEC 9.2). */
export const LIMIT_RANGES: Record<keyof NodeLimits, [number, number, number]> = {
	connections: [1024, 1, 1_000_000],
	connectionsPerPeer: [4, 1, 1024],
	connectionsPerIp: [16, 1, 65_536],
	handshakes: [64, 1, 65_536],
	handshakeRate: [10, 1, 10_000],
	idleTimeoutS: [300, 0, 86_400],
	inboundCalls: [64, 1, 4096],
	bufferedBytes: [8 * 1024 * 1024, 65_536, 1 << 30],
	tokensPerPeer: [8, 1, 64],
	tokenSize: [4096, 256, 65_536],
	tokenBlocks: [8, 1, 64],
	datalogFacts: [1000, 1, 100_000],
	datalogIterations: [100, 1, 10_000],
	datalogTimeMs: [5, 1, 1000],
	admissionS: [10, 1, 60],
};

export const DEFAULT_NODE_LIMITS = Object.fromEntries(Object.entries(LIMIT_RANGES).map(([k, [d]]) => [k, d])) as NodeLimits;

export type IssueCode = "missing" | "type" | "range" | "format" | "unknown" | "duplicate" | "profile" | "conflict";
export type ConfigIssue = { path: string; code: IssueCode; message: string };

/** Höchstens so viele Adressen in `announce` (wie im Record, SPEC 2). */
export const MAX_ANNOUNCE = 16;
/** Höchstens so viele pkarr-Relays. */
export const MAX_PKARR_RELAYS = 8;

/**
 * URL eines pkarr-Relays: `http://` oder `https://`, danach ein Host, höchstens 256 Zeichen,
 * nur sichtbares ASCII, ohne `?` und `#` (gleich in Go und Rust).
 */
export function isRelayUrl(s: string): boolean {
	const rest = s.startsWith("https://") ? s.slice(8) : s.startsWith("http://") ? s.slice(7) : undefined;
	if (rest === undefined || s.length > 256 || rest.startsWith("/") || rest === "") return false;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x21 || c > 0x7e || c === 0x3f || c === 0x23) return false;
	}
	return true;
}

const TOP_KEYS = ["v", "seed", "appKey", "profile", "listen", "announce", "mdns", "pkarr", "roots", "mode", "metadata", "local", "access", "limits", "adminRemote"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const utf8Length = (s: string) => new TextEncoder().encode(s).length;


/** Multiaddr-Text zum Lauschen: `/ip4|ip6|dns|dns4|dns6/<host>/tcp/<port>` (dieselben Regeln wie `parseMultiaddr`, SPEC 2). */
export function isListenAddr(s: string): boolean {
	try {
		return dialTarget(parseMultiaddr(s)).network !== "unix";
	} catch {
		return false;
	}
}

/** Host und Port einer Adresse aus `listen` (setzt eine gültige Adresse voraus). */
export function listenHostPort(ma: string): { host: string; port: number } {
	const [, , host = "", , port = "0"] = ma.split("/");
	return { host, port: Number(port) };
}

/** Eine Zeile zum Bestätigen beim Start (gleich in TS, Go und Rust). */
export function configSummary(n: LoadedNode): string {
	const c = n.config;
	return `config ok: profil=${c.profile} modus=${c.mode} roots=${c.roots.length} facts=${n.access.length} listen=${c.listen.join(",") || "-"}`;
}

/** Ganze Zahl im Bereich; `1.0` und `1e3` gelten als ganze Zahlen (in allen drei Sprachen gleich). */
function checkInt(v: unknown, min: number, max: number): IssueCode | undefined {
	if (typeof v !== "number" || !Number.isFinite(v) || !Number.isInteger(v)) return "type";
	return v < min || v > max ? "range" : undefined;
}

/** Prüft eine geparste `node.json`; gibt die vollständige Konfiguration oder alle Fehler zurück. */
export function checkNodeConfig(raw: unknown): { config?: NodeConfigFile; issues: ConfigIssue[] } {
	const issues: ConfigIssue[] = [];
	const add = (path: string, code: IssueCode, message: string) => issues.push({ path, code, message });
	if (!isObject(raw)) return { issues: [{ path: "", code: "type", message: "Konfiguration muss ein JSON-Objekt sein" }] };
	for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) add(k, "unknown", `unbekannter Schlüssel „${k}“`);

	const str = (key: string, required: boolean): string | undefined => {
		const v = raw[key];
		if (v === undefined) {
			if (required) add(key, "missing", `„${key}“ fehlt`);
			return undefined;
		}
		if (typeof v !== "string") {
			add(key, "type", `„${key}“ muss ein String sein`);
			return undefined;
		}
		return v;
	};

	if (raw.v === undefined) add("v", "missing", "„v“ fehlt (Version der Datei, 1)");
	else {
		const c = checkInt(raw.v, 1, 1);
		if (c) add("v", c, "„v“ muss 1 sein");
	}

	const seed = str("seed", true);
	if (seed === "") add("seed", "format", "Pfad der Seed-Datei ist leer");

	const appKey = str("appKey", true);
	if (appKey !== undefined && (appKey.length === 0 || utf8Length(appKey) > 256)) add("appKey", "format", "appKey muss 1 bis 256 Byte lang sein");

	const profileRaw = str("profile", false);
	let profile: Profile = "pq";
	if (profileRaw !== undefined) {
		if (profileRaw === "pq" || profileRaw === "classic") profile = profileRaw;
		else add("profile", "format", "Profil muss „pq“ oder „classic“ sein");
	}

	const modeRaw = str("mode", false);
	let mode: NodeConfigFile["mode"] = "closed";
	if (modeRaw !== undefined) {
		if (modeRaw === "closed" || modeRaw === "open") mode = modeRaw;
		else add("mode", "format", "Modus muss „closed“ oder „open“ sein");
	}

	let access: string | null = null;
	if (raw.access !== undefined && raw.access !== null) {
		if (typeof raw.access !== "string") add("access", "type", "„access“ muss ein String oder null sein");
		else if (raw.access === "") add("access", "format", "Pfad von access.datalog ist leer");
		else access = raw.access;
	}

	const list = (key: string, each: (s: string, path: string) => string | undefined): string[] => {
		const v = raw[key];
		if (v === undefined) return [];
		if (!Array.isArray(v)) {
			add(key, "type", `„${key}“ muss eine Liste sein`);
			return [];
		}
		const out: string[] = [];
		v.forEach((x, i) => {
			const path = `${key}[${i}]`;
			if (typeof x !== "string") add(path, "type", "Eintrag muss ein String sein");
			else {
				const r = each(x, path);
				if (r !== undefined) out.push(r);
			}
		});
		return out;
	};

	const listen = list("listen", (s, path) => {
		if (isListenAddr(s)) return s;
		add(path, "format", `keine Adresse zum Lauschen: ${s} (z. B. /ip4/0.0.0.0/tcp/4100)`);
		return undefined;
	});

	let announce: string[] | null = null;
	if (raw.announce !== undefined && raw.announce !== null) {
		const seenMa = new Set<string>();
		announce = list("announce", (s, path) => {
			let b: Uint8Array;
			try {
				b = parseMultiaddr(s);
			} catch {
				add(path, "format", `keine gültige Multiaddr: ${s}`);
				return undefined;
			}
			const k = toHex(b);
			if (seenMa.has(k)) {
				add(path, "duplicate", "Adresse steht doppelt in der Liste");
				return undefined;
			}
			seenMa.add(k);
			return s;
		});
		if (Array.isArray(raw.announce) && raw.announce.length > MAX_ANNOUNCE) add("announce", "range", `höchstens ${MAX_ANNOUNCE} Adressen (SPEC 2)`);
	}

	const seen = new Set<string>();
	const roots = list("roots", (s, path) => {
		let id: Uint8Array;
		try {
			id = parseRootIdText(s);
		} catch {
			add(path, "format", "keine gültige Root-ID");
			return undefined;
		}
		const text = rootIdText(id);
		if (seen.has(text)) {
			add(path, "duplicate", "Root steht doppelt in der Liste");
			return undefined;
		}
		seen.add(text);
		if (profile === "pq" && rootIdProfile(id) === "classic") {
			add(path, "profile", "Root im Profil classic hat kein PQ-Siegel und gewährt im Profil pq keine Rechte (SPEC 8.11)");
			return undefined;
		}
		return text;
	});

	let metadata = 1;
	if (raw.metadata !== undefined) {
		const c = checkInt(raw.metadata, 0, MAX_METADATA_LEVEL);
		if (c) add("metadata", c, "„metadata“ muss eine ganze Zahl von 0 bis 2 sein (SPEC 5.3)");
		else metadata = raw.metadata as number;
	}

	let local: string | false | null = null;
	if (raw.local !== undefined && raw.local !== null) {
		if (raw.local === false) local = false;
		else if (typeof raw.local !== "string") add("local", "type", "„local“ muss ein Pfad, false oder null sein");
		else if (raw.local === "") add("local", "format", "Pfad des lokalen Transports ist leer");
		else local = raw.local;
	}

	let mdns = true;
	if (raw.mdns !== undefined) {
		if (typeof raw.mdns !== "boolean") add("mdns", "type", "„mdns“ muss true oder false sein");
		else mdns = raw.mdns;
	}
	const seenRelay = new Set<string>();
	const pkarr = list("pkarr", (s, path) => {
		if (!isRelayUrl(s)) {
			add(path, "format", `keine URL eines pkarr-Relays: ${s} (http:// oder https://)`);
			return undefined;
		}
		if (seenRelay.has(s)) {
			add(path, "duplicate", "Relay steht doppelt in der Liste");
			return undefined;
		}
		seenRelay.add(s);
		return s;
	});
	if (Array.isArray(raw.pkarr) && raw.pkarr.length > MAX_PKARR_RELAYS) add("pkarr", "range", `höchstens ${MAX_PKARR_RELAYS} Relays`);
	if (metadata === 2 && Array.isArray(raw.pkarr) && raw.pkarr.length > 0) add("pkarr", "conflict", "in Metadaten-Stufe 2 ist pkarr aus (SPEC 5.3)");
	let adminRemote = false;
	if (raw.adminRemote !== undefined) {
		if (typeof raw.adminRemote !== "boolean") add("adminRemote", "type", "„adminRemote“ muss true oder false sein");
		else adminRemote = raw.adminRemote;
	}

	const limits: NodeLimits = { ...DEFAULT_NODE_LIMITS };
	if (raw.limits !== undefined) {
		if (!isObject(raw.limits)) add("limits", "type", "„limits“ muss ein Objekt sein");
		else
			for (const [k, v] of Object.entries(raw.limits)) {
				const range = LIMIT_RANGES[k as keyof NodeLimits];
				if (!range || !Object.hasOwn(LIMIT_RANGES, k)) {
					add(`limits.${k}`, "unknown", `unbekannte Grenze „${k}“`);
					continue;
				}
				const c = checkInt(v, range[1], range[2]);
				if (c) add(`limits.${k}`, c, `${k} muss eine ganze Zahl von ${range[1]} bis ${range[2]} sein`);
				else limits[k as keyof NodeLimits] = v as number;
			}
	}

	issues.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	if (issues.length) return { issues };
	return { config: { v: 1, seed: seed!, appKey: appKey!, profile, listen, announce, roots, mode, access, limits, metadata, local, adminRemote, mdns, pkarr }, issues };
}

// ---------------------------------------------------------------------------
// access.datalog (SPEC 8.4, 8.9)

/** Lokales Gruppenrecht: `group_right(g, m)` oder `group_prefix(g, p)`. */
export type AccessFact = { kind: "group_right" | "group_prefix"; group: string; value: string };

/** Höchstzahl der Facts in `access.datalog`. */
export const MAX_ACCESS_FACTS = 10_000;

/**
 * Liest `access.datalog`. Erlaubt sind nur `group_right("g", "m");` und
 * `group_prefix("g", "p");` mit Namen nach SPEC 8.3 sowie Kommentare `// …`. Fehler
 * nennen die Zeile (`access-syntax`).
 */
export function parseAccess(text: string): AccessFact[] {
	const facts: AccessFact[] = [];
	let i = 0;
	let line = 1;
	const fail = (msg: string): never => {
		const e = wireError("access-syntax", `access.datalog, Zeile ${line}: ${msg}`) as Error & { line?: number };
		e.line = line;
		throw e;
	};
	const skip = () => {
		for (;;) {
			const c = text[i];
			if (c === "\n") {
				line++;
				i++;
			} else if (c === " " || c === "\t" || c === "\r") i++;
			else if (c === "/" && text[i + 1] === "/") while (i < text.length && text[i] !== "\n") i++;
			else return;
		}
	};
	const expect = (ch: string) => {
		skip();
		if (text[i] !== ch) fail(`„${ch}“ erwartet`);
		i++;
	};
	const ident = (): string => {
		skip();
		const m = /^[a-z_]+/.exec(text.slice(i, i + 32));
		if (!m) fail("Fact erwartet (group_right oder group_prefix)");
		i += m![0].length;
		return m![0];
	};
	const string = (): string => {
		skip();
		if (text[i] !== '"') fail("String erwartet");
		const end = text.indexOf('"', i + 1);
		const nl = text.indexOf("\n", i + 1);
		if (end < 0 || (nl >= 0 && nl < end)) fail("String nicht abgeschlossen");
		const s = text.slice(i + 1, end);
		if (!NAME_PATTERN.test(s)) fail(`Name nicht erlaubt: ${JSON.stringify(s)} (nur A–Z, a–z, 0–9 und _ . : / -, höchstens 128 Byte)`);
		i = end + 1;
		return s;
	};
	for (;;) {
		skip();
		if (i >= text.length) return facts;
		const kind = ident();
		if (kind !== "group_right" && kind !== "group_prefix") fail(`unbekannter Fact „${kind}“; erlaubt sind group_right und group_prefix`);
		expect("(");
		const group = string();
		if (group === "") fail("Gruppenname ist leer");
		expect(",");
		const value = string();
		if (value === "" && kind === "group_right") fail("Methodenname ist leer");
		expect(")");
		expect(";");
		if (facts.length >= MAX_ACCESS_FACTS) fail(`mehr als ${MAX_ACCESS_FACTS} Facts`);
		facts.push({ kind: kind as AccessFact["kind"], group, value });
	}
}

/** Kanonischer Datalog-Text für den Authorizer: ein Fact pro Zeile. */
export function accessCode(facts: AccessFact[]): string {
	return facts.map((f) => `${f.kind}("${f.group}", "${f.value}");`).join("\n");
}

// ---------------------------------------------------------------------------
// Laden vom Dateisystem

export type LoadedNode = { path: string; config: NodeConfigFile; seed: Uint8Array; roots: Uint8Array[]; access: AccessFact[] };

/** Fehler beim Laden; `issues` enthält alle Befunde. */
export type ConfigError = Error & { code: "config"; issues: ConfigIssue[] };

function configError(path: string, issues: ConfigIssue[]): ConfigError {
	const lines = issues.map((x) => `  ${x.path || "(Datei)"}: ${x.message}`);
	const e = wireError("config", `${path} ist ungültig:\n${lines.join("\n")}`) as ConfigError;
	e.issues = issues;
	return e;
}

/** Seed-Datei: 64 Hex-Zeichen, Leerraum am Ende erlaubt. */
export function parseSeedFile(text: string): Uint8Array | undefined {
	const t = text.trim();
	return /^[0-9a-fA-F]{64}$/.test(t) ? fromHex(t.toLowerCase()) : undefined;
}

/** Lädt `node.json` samt Seed und `access.datalog` und prüft alles; Pfade relativ zur Datei. */
export async function loadNodeConfig(path: string): Promise<LoadedNode> {
	const abs = resolve(path);
	const rel = (p: string) => (isAbsolute(p) ? p : resolve(dirname(abs), p));
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(abs, "utf8"));
	} catch (e) {
		throw configError(path, [{ path: "", code: "format", message: `kein gültiges JSON (${(e as Error).message})` }]);
	}
	const { config, issues } = checkNodeConfig(raw);
	if (!config) throw configError(path, issues);
	const more: ConfigIssue[] = [];
	let seed: Uint8Array | undefined;
	try {
		seed = parseSeedFile(await readFile(rel(config.seed), "utf8"));
		if (!seed) more.push({ path: "seed", code: "format", message: "Seed-Datei muss genau 64 Hex-Zeichen enthalten" });
	} catch {
		more.push({ path: "seed", code: "missing", message: `Seed-Datei nicht lesbar: ${rel(config.seed)}` });
	}
	let access: AccessFact[] = [];
	if (config.access !== null) {
		try {
			access = parseAccess(await readFile(rel(config.access), "utf8"));
		} catch (e) {
			const msg = (e as Error).message;
			more.push({ path: "access", code: (e as { code?: string }).code === "access-syntax" ? "format" : "missing", message: (e as { code?: string }).code === "access-syntax" ? msg : `access.datalog nicht lesbar: ${rel(config.access)}` });
		}
	}
	if (more.length) throw configError(path, more);
	return { path: abs, config, seed: seed!, roots: config.roots.map(parseRootIdText), access };
}
