/**
 * Befehle `alligator-admin node …` gegen einen laufenden Knoten (PLANUNG 3b.5; SPEC 11.1).
 *
 * Ziel ist entweder **lokal** (`--node node.json`: Named Pipe bzw. Unix-Socket, ohne
 * Token, 11.1) oder **über das Netz** (`--peer <peer-id> --addr host:port --token datei`:
 * mit der eigenen Identität aus `admin.seed` und einem Token, das der Root ausgestellt
 * hat). `node connect` prüft das Ziel und merkt es sich in `admin.target.json`; die
 * übrigen Befehle nehmen es von dort, wenn keine Ziel-Optionen angegeben sind.
 * Schlüssel verlassen den Node-Prozess nie.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
	type Address,
	call,
	closeRpc,
	connectAddrs,
	connectHello,
	createIdentity,
	createService,
	fromHex,
	isCallError,
	isWireError,
	loadNodeConfig,
	configLocalPath,
	parseMultiaddr,
	parsePeerIdText,
	parseRootIdText,
	parseTokenText,
	peerIdText,
	type Profile,
	rootIdText,
	type RpcConn,
	serveRpc,
	source,
	toHex,
	type TokenBundle,
	tokenRefsOf,
	tokenText,
	type Value,
} from "@alligator/wire";
import { type Args, many, one } from "./args.ts";
import type { Io } from "./cli.ts";

const DEFAULT_IDENTITY = "admin.seed";
const DEFAULT_TARGET = "admin.target.json";

/** Gemerktes Ziel (admin.target.json). Pfade relativ zum Arbeitsordner wie angegeben. */
export type Target =
	| { kind: "lokal"; node: string; path: string; peer: string; appKey: string; profile: Profile }
	| { kind: "netz"; peer: string; addr: string; tokens: string[]; appKey: string; profile: Profile };

/** Eigene Identität des Admins (Seed in `admin.seed`, 0600); `create` legt sie an. */
function identitySeed(a: Args, io: Io, create: boolean): Uint8Array {
	const path = resolve(io.cwd, one(a, "identity") ?? DEFAULT_IDENTITY);
	if (!existsSync(path)) {
		if (!create) throw new Error(`Identität fehlt: ${path} (zuerst „node whoami“)`);
		writeFileSync(path, toHex(io.random(32)) + "\n", { flag: "wx", mode: 0o600 });
		io.err(`Identität angelegt: ${path} (nie einchecken)`);
	}
	const seed = fromHex(readFileSync(path, "utf8").trim());
	if (seed.length !== 32) throw new Error(`${path}: kein Seed (64 Hex-Zeichen)`);
	return seed;
}

/** Ziel aus den Optionen; `undefined`, wenn keine angegeben sind. */
async function targetFromArgs(a: Args, io: Io): Promise<Target | undefined> {
	const node = one(a, "node");
	if (node) {
		const n = await loadNodeConfig(resolve(io.cwd, node));
		const peer = createIdentity(n.seed, n.config.profile).peerId;
		const path = one(a, "local") ?? configLocalPath(n.config.local, peer, dirname(resolve(io.cwd, node)));
		if (!path) throw new Error(`${node}: lokaler Transport abgeschaltet („local“: false); --local angeben oder über das Netz verbinden`);
		return { kind: "lokal", node, path, peer: peerIdText(peer), appKey: n.config.appKey, profile: n.config.profile };
	}
	const peer = one(a, "peer");
	if (!peer) return undefined;
	const addr = one(a, "addr");
	const tokens = many(a, "token");
	if (!addr || !tokens.length) throw new Error("über das Netz: --peer, --addr (host:port oder Multiaddrs) und --token datei angeben");
	if (addr.startsWith("/")) for (const m of addr.split(",")) parseMultiaddr(m); // früh melden
	const appKey = one(a, "app-key");
	if (!appKey) throw new Error("--app-key fehlt");
	const profile = (one(a, "profile") ?? "pq") as Profile;
	if (profile !== "pq" && profile !== "classic") throw new Error("--profile pq oder classic");
	parsePeerIdText(peer);
	return { kind: "netz", peer, addr, tokens, appKey, profile };
}

async function target(a: Args, io: Io): Promise<Target> {
	const t = await targetFromArgs(a, io);
	if (t) return t;
	const path = resolve(io.cwd, one(a, "target") ?? DEFAULT_TARGET);
	if (!existsSync(path)) throw new Error("kein Ziel: --node node.json oder --peer … angeben, oder zuerst „node connect“");
	return JSON.parse(readFileSync(path, "utf8")) as Target;
}

function hostPort(s: string): { host: string; port: number } {
	const i = s.lastIndexOf(":");
	const port = Number(s.slice(i + 1));
	if (i < 0 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Adresse nicht lesbar: ${s} (host:port)`);
	return { host: s.slice(0, i).replace(/^\[(.*)\]$/, "$1"), port };
}

const CLIENT = createService([]);
/** Wartezeiten zwischen den Versuchen; zusammen länger als ein Fenster von handshakeRate. */
const RETRY_MS = [250, 500, 1000, undefined];

/**
 * Verbindung zum Ziel mit der eigenen Identität (`admin.seed`), damit das Audit-Log den
 * Admin wiedererkennt (SPEC 11). Lokal geht es auch ohne: dann mit einer Wegwerf-Identität.
 */
async function open(t: Target, a: Args, io: Io): Promise<RpcConn> {
	let address: Address | undefined;
	let seed: Uint8Array;
	let tokens: TokenBundle[] = [];
	if (t.kind === "lokal") {
		address = { path: t.path };
		seed = existsSync(resolve(io.cwd, one(a, "identity") ?? DEFAULT_IDENTITY)) ? identitySeed(a, io, false) : io.random(32);
	} else {
		// Multiaddrs (SPEC 2, mit Komma getrennt; Happy Eyeballs) oder host:port
		address = t.addr.startsWith("/") ? undefined : hostPort(t.addr);
		seed = identitySeed(a, io, false);
		tokens = t.tokens.map((f) => parseTokenText(readFileSync(resolve(io.cwd, f), "utf8")));
	}
	const cfg = { profile: t.profile, appKey: t.appKey, seed, remote: parsePeerIdText(t.peer) };
	const hello = { features: 0n, manifestHash: CLIENT.manifestHash, tokenRefs: tokenRefsOf(tokens) };
	// Ein Knoten lässt Handshakes über seinen Grenzen still scheitern (SPEC 9.3, z. B.
	// handshakeRate pro Sekunde); viele Befehle hintereinander warten deshalb kurz.
	for (const wait of RETRY_MS) {
		try {
			const sc = address ? await connectHello(address, cfg, hello) : await connectAddrs((t as { addr: string }).addr.split(",").map(parseMultiaddr), cfg, hello);
			return serveRpc(sc, CLIENT, { tokens });
		} catch (e) {
			if (wait === undefined || !isWireError(e, "handshake")) throw new Error(`Verbindung zu ${t.kind === "lokal" ? t.path : t.addr} gescheitert: ${(e as Error).message}`);
			await new Promise((r) => setTimeout(r, wait));
		}
	}
	throw new Error("unerreichbar");
}

/** Wert als Text: Bytes als `hex:…`, Peer-IDs als Textform. */
export function show(v: Value, key?: string): string {
	return JSON.stringify(plain(v, key));
}

function plain(v: Value, key?: string): unknown {
	if (v instanceof Uint8Array) {
		if (key === "peer-id" || key === "peer") {
			try {
				return peerIdText(v);
			} catch {
				// keine Peer-ID: als Hex
			}
		}
		return "hex:" + toHex(v);
	}
	if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
	if (Array.isArray(v)) return v.map((x) => plain(x));
	if (v instanceof Map) return Object.fromEntries([...v.entries()].map(([k, x]) => [String(k), plain(x, String(k))]));
	if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x, k)]));
	return v;
}

/** Argument der Befehlszeile: `hex:…` = Bytes, sonst JSON, sonst Text. */
export function parseValue(s: string): Value {
	if (s.startsWith("hex:")) return fromHex(s.slice(4));
	try {
		return JSON.parse(s) as Value;
	} catch {
		return s;
	}
}

/** Ruft eine Methode auf und übersetzt Fehler in eine Meldung mit Code. */
async function invoke(c: RpcConn, m: string, args: Value[]): Promise<Value> {
	try {
		return await call(c, m, args);
	} catch (e) {
		throw callFailed(m, e);
	}
}

function callFailed(m: string, e: unknown): Error {
	if (isCallError(e)) return new Error(`${m}: ${e.callCode}${e.callMessage ? ` ${e.callMessage}` : ""}`);
	return e as Error;
}

/** Öffnet das Ziel, führt `f` aus und schließt die Verbindung. */
async function withNode<T>(a: Args, io: Io, f: (c: RpcConn, t: Target) => Promise<T>): Promise<T> {
	const t = await target(a, io);
	const c = await open(t, a, io);
	try {
		return await f(c, t);
	} finally {
		closeRpc(c);
	}
}

function printMap(io: Io, v: Value): void {
	const o = plain(v) as Record<string, unknown>;
	const w = Math.max(...Object.keys(o).map((k) => k.length));
	for (const k of Object.keys(o).sort()) io.out(`${k.padEnd(w)}  ${typeof o[k] === "string" ? o[k] : JSON.stringify(o[k])}`);
}

async function whoami(a: Args, io: Io): Promise<void> {
	const seed = identitySeed(a, io, true);
	io.out(peerIdText(createIdentity(seed, (one(a, "profile") ?? "pq") as Profile).peerId));
}

async function connect(a: Args, io: Io): Promise<void> {
	const t = await targetFromArgs(a, io);
	if (!t) throw new Error("Ziel fehlt: --node node.json oder --peer <peer-id> --addr host:port --token datei");
	const c = await open(t, a, io);
	try {
		const status = await invoke(c, "admin.status", []);
		const path = resolve(io.cwd, one(a, "target") ?? DEFAULT_TARGET);
		writeFileSync(path, JSON.stringify(t, null, "\t") + "\n");
		io.err(`verbunden (${t.kind}), Ziel gemerkt: ${path}`);
		printMap(io, status);
	} finally {
		closeRpc(c);
	}
}

async function status(a: Args, io: Io): Promise<void> {
	await withNode(a, io, async (c) => printMap(io, await invoke(c, "admin.status", [])));
}

/** Items eines Streams als Zeilen; `--live` folgt, bis der Prozess beendet wird. */
async function stream(a: Args, io: Io, m: string, args: Value[], line: (v: Value) => string): Promise<void> {
	await withNode(a, io, async (c) => {
		const s = source(c, m, args);
		try {
			for await (const v of s) io.out(line(v));
			io.err(`${await s.result} Einträge`);
		} catch (e) {
			throw callFailed(m, e);
		}
	});
}

function peers(a: Args, io: Io): Promise<void> {
	return stream(a, io, "admin.peers", [a.flags.has("live")], (v) => {
		const p = plain(v) as Record<string, unknown>;
		const end = p.ende === undefined ? "" : ` ende=${p.ende}`;
		return `${p["peer-id"]} ${p.richtung} ${p.adresse} seit=${p.seit} offen=${p["offene-aufrufe"]}${end}`;
	});
}

/** `--since`: Zeit in ms, Datum oder Dauer zurück (`1h`, `2d`). */
function since(a: Args, io: Io): number {
	const s = one(a, "since");
	if (s === undefined) return 0;
	if (/^\d+$/.test(s)) return Number(s);
	const m = /^(\d+)([dhm])$/.exec(s);
	if (m) return io.now().getTime() - Number(m[1]) * { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as "d" | "h" | "m"];
	const d = new Date(s).getTime();
	if (Number.isNaN(d)) throw new Error(`--since nicht lesbar: ${s}`);
	return d;
}

function log(a: Args, io: Io): Promise<void> {
	return stream(a, io, "admin.log", [since(a, io), a.flags.has("live")], (v) => {
		const [t, kind, peer, ip, detail] = v as [number, string, Uint8Array | null, string | null, string];
		const when = new Date(Number(t)).toISOString();
		return [when, kind, peer ? `peer=${toHex(peer)}` : "", ip ? `ip=${ip}` : "", detail].filter(Boolean).join(" ");
	});
}

/** Root-ID als Text oder aus einer Datei `….id`. */
function rootIdArg(s: string | undefined, io: Io): Uint8Array {
	if (!s) throw new Error("Root-ID fehlt");
	const p = resolve(io.cwd, s);
	return parseRootIdText(existsSync(p) ? readFileSync(p, "utf8").trim() : s);
}

async function roots(a: Args, io: Io): Promise<void> {
	const [cmd, arg] = a.positional;
	await withNode(a, io, async (c) => {
		if (cmd === "ls") for (const r of (await invoke(c, "admin.roots.ls", [])) as Uint8Array[]) io.out(rootIdText(r));
		else if (cmd === "add") {
			const pq = one(a, "pq-key");
			await invoke(c, "admin.roots.add", pq ? [rootIdArg(arg, io), fromHex(readArg(pq, io))] : [rootIdArg(arg, io)]);
			io.err("Root hinzugefügt");
		} else if (cmd === "remove") {
			await invoke(c, "admin.roots.remove", [rootIdArg(arg, io)]);
			io.err("Root entfernt");
		} else throw new Error("node roots ls | add <root-id> | remove <root-id>");
	});
}

/** Wert direkt oder Inhalt einer Datei. */
function readArg(s: string, io: Io): string {
	const p = resolve(io.cwd, s);
	return (existsSync(p) ? readFileSync(p, "utf8") : s).trim();
}

async function groups(a: Args, io: Io): Promise<void> {
	const [cmd, name] = a.positional;
	await withNode(a, io, async (c) => {
		if (cmd === "ls") {
			for (const [g, rights, prefixes] of (await invoke(c, "admin.groups.ls", [])) as Array<[string, string[], string[]]>)
				io.out(`${g}: ${[...rights, ...prefixes.map((p) => p + "*")].join(" ")}`);
		} else if (cmd === "set") {
			if (!name) throw new Error("Name der Gruppe fehlt");
			await invoke(c, "admin.groups.set", [name, many(a, "right"), many(a, "prefix")]);
			io.err(`Gruppe ${name} gesetzt`);
		} else if (cmd === "remove") {
			if (!name) throw new Error("Name der Gruppe fehlt");
			await invoke(c, "admin.groups.remove", [name]);
			io.err(`Gruppe ${name} entfernt`);
		} else throw new Error("node groups ls | set <name> [--right m]… [--prefix p.]… | remove <name>");
	});
}

async function tokens(a: Args, io: Io): Promise<void> {
	const [cmd, arg] = a.positional;
	await withNode(a, io, async (c) => {
		if (cmd === "ls") for (const r of (await invoke(c, "admin.tokens.ls", [])) as Uint8Array[]) io.out(toHex(r));
		else if (cmd === "put") {
			if (!arg) throw new Error("Token-Datei fehlt");
			const t = parseTokenText(readFileSync(resolve(io.cwd, arg), "utf8"));
			io.out(toHex((await invoke(c, "admin.tokens.put", [tokenText(t)])) as Uint8Array));
		} else if (cmd === "remove") {
			if (!arg) throw new Error("token-ref fehlt");
			await invoke(c, "admin.tokens.remove", [fromHex(arg)]);
			io.err("Token entfernt");
		} else throw new Error("node tokens ls | put <datei> | remove <token-ref>");
	});
}

async function revocations(a: Args, io: Io): Promise<void> {
	const [cmd, file] = a.positional;
	if (cmd !== "put" || !file) throw new Error("node revocations put <datei.rev>");
	const entry = new Uint8Array(readFileSync(resolve(io.cwd, file)));
	await withNode(a, io, async (c) => {
		await invoke(c, "admin.revocations.put", [entry]);
		io.err("Widerruf eingetragen");
	});
}

/** `key=wert` und `limits.key=wert` zu einer Map; Werte als JSON, sonst Text. */
export function configArgs(pairs: string[]): { [key: string]: Value } {
	const out: { [key: string]: Value } = {};
	for (const p of pairs) {
		const i = p.indexOf("=");
		if (i < 1) throw new Error(`schlüssel=wert erwartet: ${p}`);
		const keys = p.slice(0, i).split(".");
		let o = out;
		for (const k of keys.slice(0, -1)) o = (o[k] ??= {}) as { [key: string]: Value };
		o[keys.at(-1)!] = parseValue(p.slice(i + 1));
	}
	return out;
}

async function config(a: Args, io: Io): Promise<void> {
	const [cmd, ...pairs] = a.positional;
	await withNode(a, io, async (c) => {
		if (cmd === "get") printMap(io, await invoke(c, "admin.config.get", []));
		else if (cmd === "set" && pairs.length) {
			await invoke(c, "admin.config.set", [configArgs(pairs)]);
			io.err("gespeichert; wirkt nach dem Neustart des Knotens");
		} else throw new Error("node config get | set schlüssel=wert…");
	});
}

/** Auskunft bzw. Löschung zu einer Peer-ID auf diesem Knoten (SPEC 14.4). */
async function privacy(a: Args, io: Io): Promise<void> {
	const [cmd, peer] = a.positional;
	if ((cmd !== "export" && cmd !== "delete") || !peer) throw new Error("node privacy export | delete <peer-id>");
	const id = parsePeerIdText(peer);
	await withNode(a, io, async (c) => io.out(show(await invoke(c, `admin.privacy.${cmd}`, [id]))));
}

async function callCmd(a: Args, io: Io): Promise<void> {
	const [m, ...args] = a.positional;
	if (!m) throw new Error("Methode fehlt");
	await withNode(a, io, async (c) => io.out(show(await invoke(c, m, args.map(parseValue)))));
}

/** Befehle unter `node`, nach dem zweiten Wort. */
export const NODE_COMMANDS: Record<string, (a: Args, io: Io) => Promise<void>> = {
	whoami,
	connect,
	status,
	peers,
	log,
	roots,
	groups,
	tokens,
	revocations,
	config,
	privacy,
	call: callCmd,
};
