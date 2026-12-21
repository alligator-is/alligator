/**
 * Commands `alligator-admin node …` against a running node (PLANUNG 3b.5; SPEC 11.1).
 *
 * The target is either **local** (`--node node.json`: named pipe or Unix socket, without
 * token, 11.1) or **over the network** (`--peer <peer-id> --addr host:port --token file`:
 * with the own identity from `admin.seed` and a token issued by the root).
 * `node connect` checks the target and remembers it in `admin.target.json`; the
 * other commands take it from there if no target options are given.
 * Keys never leave the Node process.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
	type Address,
	call,
	describe,
	closeRpc,
	connectAddrs,
	connectHello,
	createIdentity,
	createService,
	fromHex,
	isCallError,
	isAlligatorError,
	loadNodeConfig,
	configLocalPath,
	parseMultiaddr,
	parsePeerIdText,
	parseRootIdText,
	parseTokenText,
	peerIdText,
	remoteManifest,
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
} from "@alligator/core";
import { type Args, many, one } from "./args.ts";
import type { Io } from "./cli.ts";
import { fail, msg } from "./i18n.ts";

const DEFAULT_IDENTITY = "admin.seed";
const DEFAULT_TARGET = "admin.target.json";

/** Remembered target (admin.target.json). Paths relative to the working directory as given. */
export type Target =
	| { kind: "local"; node: string; path: string; peer: string; appKey: string; profile: Profile }
	| { kind: "network"; peer: string; addr: string; tokens: string[]; appKey: string; profile: Profile };

/** The admin's own identity (seed in `admin.seed`, 0600); `create` creates it. */
function identitySeed(a: Args, io: Io, create: boolean): Uint8Array {
	const path = resolve(io.cwd, one(a, "identity") ?? DEFAULT_IDENTITY);
	if (!existsSync(path)) {
		if (!create) fail("identityMissing", { path });
		writeFileSync(path, toHex(io.random(32)) + "\n", { flag: "wx", mode: 0o600 });
		io.err(msg(io.lang, "identityCreated", { path }));
	}
	const seed = fromHex(readFileSync(path, "utf8").trim());
	if (seed.length !== 32) fail("noSeed", { path });
	return seed;
}

/** Target from the options; `undefined` if none are given. */
async function targetFromArgs(a: Args, io: Io): Promise<Target | undefined> {
	const node = one(a, "node");
	if (node) {
		const n = await loadNodeConfig(resolve(io.cwd, node));
		const peer = createIdentity(n.seed, n.config.profile).peerId;
		const path = one(a, "local") ?? configLocalPath(n.config.local, peer, dirname(resolve(io.cwd, node)));
		if (!path) fail("localOff", { node });
		return { kind: "local", node, path, peer: peerIdText(peer), appKey: n.config.appKey, profile: n.config.profile };
	}
	const peer = one(a, "peer");
	if (!peer) return undefined;
	const addr = one(a, "addr");
	const tokens = many(a, "token");
	if (!addr || !tokens.length) fail("networkArgs");
	if (addr.startsWith("/")) for (const m of addr.split(",")) parseMultiaddr(m); // report early
	const appKey = one(a, "app-key");
	if (!appKey) fail("appKeyMissing");
	const profile = (one(a, "profile") ?? "pq") as Profile;
	if (profile !== "pq" && profile !== "classic") fail("profileArg");
	parsePeerIdText(peer);
	return { kind: "network", peer, addr, tokens, appKey, profile };
}

async function target(a: Args, io: Io): Promise<Target> {
	const t = await targetFromArgs(a, io);
	if (t) return t;
	const path = resolve(io.cwd, one(a, "target") ?? DEFAULT_TARGET);
	if (!existsSync(path)) fail("noTarget");
	return JSON.parse(readFileSync(path, "utf8")) as Target;
}

function hostPort(s: string): { host: string; port: number } {
	const i = s.lastIndexOf(":");
	const port = Number(s.slice(i + 1));
	if (i < 0 || !Number.isInteger(port) || port < 1 || port > 65535) fail("addressUnreadable", { s });
	return { host: s.slice(0, i).replace(/^\[(.*)\]$/, "$1"), port };
}

const CLIENT = createService([]);
/** Wait times between attempts; together longer than one handshakeRate window. */
const RETRY_MS = [250, 500, 1000, undefined];

/**
 * Connection to the target with the own identity (`admin.seed`), so that the audit log
 * recognizes the admin (SPEC 11). Locally it also works without: then with a throwaway identity.
 */
async function open(t: Target, a: Args, io: Io): Promise<RpcConn> {
	let address: Address | undefined;
	let seed: Uint8Array;
	let tokens: TokenBundle[] = [];
	if (t.kind === "local") {
		address = { path: t.path };
		seed = existsSync(resolve(io.cwd, one(a, "identity") ?? DEFAULT_IDENTITY)) ? identitySeed(a, io, false) : io.random(32);
	} else {
		// Multiaddrs (SPEC 2, comma-separated; Happy Eyeballs) or host:port
		address = t.addr.startsWith("/") ? undefined : hostPort(t.addr);
		seed = identitySeed(a, io, false);
		tokens = t.tokens.map((f) => parseTokenText(readFileSync(resolve(io.cwd, f), "utf8")));
	}
	const cfg = { profile: t.profile, appKey: t.appKey, seed, remote: parsePeerIdText(t.peer) };
	const hello = { features: 0n, manifestHash: CLIENT.manifestHash, tokenRefs: tokenRefsOf(tokens) };
	// A node lets handshakes beyond its limits fail silently (SPEC 9.3, e.g.
	// handshakeRate per second); many commands in a row therefore wait briefly.
	for (const wait of RETRY_MS) {
		try {
			const sc = address ? await connectHello(address, cfg, hello) : await connectAddrs((t as { addr: string }).addr.split(",").map(parseMultiaddr), cfg, hello);
			return serveRpc(sc, CLIENT, { tokens });
		} catch (e) {
			if (wait === undefined || !isAlligatorError(e, "handshake")) fail("connectFailed", { to: t.kind === "local" ? t.path : t.addr, text: (e as Error).message });
			await new Promise((r) => setTimeout(r, wait));
		}
	}
	fail("unreachable");
}

/** Value as text: bytes as `hex:…`, peer IDs in text form. */
export function show(v: Value, key?: string): string {
	return JSON.stringify(plain(v, key));
}

function plain(v: Value, key?: string): unknown {
	if (v instanceof Uint8Array) {
		if (key === "peer-id" || key === "peer") {
			try {
				return peerIdText(v);
			} catch {
				// not a peer ID: as hex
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

/** Command line argument: `hex:…` = bytes, else JSON, else text. */
export function parseValue(s: string): Value {
	if (s.startsWith("hex:")) return fromHex(s.slice(4));
	try {
		return JSON.parse(s) as Value;
	} catch {
		return s;
	}
}

/** Calls a method and translates errors into a message with code. */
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

/** Opens the target, runs `f` and closes the connection. */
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
	if (!t) fail("targetMissing");
	const c = await open(t, a, io);
	try {
		const status = await invoke(c, "admin.status", []);
		const path = resolve(io.cwd, one(a, "target") ?? DEFAULT_TARGET);
		writeFileSync(path, JSON.stringify(t, null, "\t") + "\n");
		io.err(msg(io.lang, "connected", { kind: msg(io.lang, t.kind === "local" ? "kindLocal" : "kindNetwork"), path }));
		printMap(io, status);
	} finally {
		closeRpc(c);
	}
}

async function status(a: Args, io: Io): Promise<void> {
	await withNode(a, io, async (c) => printMap(io, await invoke(c, "admin.status", [])));
}

/** Items of a stream as lines; `--live` follows until the process is terminated. */
async function stream(a: Args, io: Io, m: string, args: Value[], line: (v: Value) => string): Promise<void> {
	await withNode(a, io, async (c) => {
		const s = source(c, m, args);
		try {
			for await (const v of s) io.out(line(v));
			io.err(msg(io.lang, "entries", { n: String(await s.result) }));
		} catch (e) {
			throw callFailed(m, e);
		}
	});
}

function peers(a: Args, io: Io): Promise<void> {
	return stream(a, io, "admin.peers", [a.flags.has("live")], (v) => {
		const p = plain(v) as Record<string, unknown>;
		const end = p.end === undefined ? "" : msg(io.lang, "peerEnd", { end: String(p.end) });
		return msg(io.lang, "peerLine", { peer: String(p["peer-id"]), direction: String(p.direction), address: String(p.address), since: String(p.since), open: String(p["open-calls"]), end });
	});
}

/** `--since`: time in ms, date or duration back (`1h`, `2d`). */
function since(a: Args, io: Io): number {
	const s = one(a, "since");
	if (s === undefined) return 0;
	if (/^\d+$/.test(s)) return Number(s);
	const m = /^(\d+)([dhm])$/.exec(s);
	if (m) return io.now().getTime() - Number(m[1]) * { d: 86_400_000, h: 3_600_000, m: 60_000 }[m[2] as "d" | "h" | "m"];
	const d = new Date(s).getTime();
	if (Number.isNaN(d)) fail("sinceUnreadable", { s });
	return d;
}

function log(a: Args, io: Io): Promise<void> {
	return stream(a, io, "admin.log", [since(a, io), a.flags.has("live")], (v) => {
		const [t, kind, peer, ip, detail] = v as [number, string, Uint8Array | null, string | null, string];
		const when = new Date(Number(t)).toISOString();
		return [when, kind, peer ? `peer=${toHex(peer)}` : "", ip ? `ip=${ip}` : "", detail].filter(Boolean).join(" ");
	});
}

/** Root ID as text or from a file `….id`. */
function rootIdArg(s: string | undefined, io: Io): Uint8Array {
	if (!s) fail("rootIdMissingShort");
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
			io.err(msg(io.lang, "rootAdded"));
		} else if (cmd === "remove") {
			await invoke(c, "admin.roots.remove", [rootIdArg(arg, io)]);
			io.err(msg(io.lang, "rootRemoved"));
		} else fail("usageRoots");
	});
}

/** Value directly or content of a file. */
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
			if (!name) fail("groupNameMissing");
			await invoke(c, "admin.groups.set", [name, many(a, "right"), many(a, "prefix")]);
			io.err(msg(io.lang, "groupSet", { name }));
		} else if (cmd === "remove") {
			if (!name) fail("groupNameMissing");
			await invoke(c, "admin.groups.remove", [name]);
			io.err(msg(io.lang, "groupRemoved", { name }));
		} else fail("usageGroups");
	});
}

async function tokens(a: Args, io: Io): Promise<void> {
	const [cmd, arg] = a.positional;
	await withNode(a, io, async (c) => {
		if (cmd === "ls") for (const r of (await invoke(c, "admin.tokens.ls", [])) as Uint8Array[]) io.out(toHex(r));
		else if (cmd === "put") {
			if (!arg) fail("tokenFileMissing");
			const t = parseTokenText(readFileSync(resolve(io.cwd, arg), "utf8"));
			io.out(toHex((await invoke(c, "admin.tokens.put", [tokenText(t)])) as Uint8Array));
		} else if (cmd === "remove") {
			if (!arg) fail("tokenRefMissing");
			await invoke(c, "admin.tokens.remove", [fromHex(arg)]);
			io.err(msg(io.lang, "tokenRemoved"));
		} else fail("usageTokens");
	});
}

async function revocations(a: Args, io: Io): Promise<void> {
	const [cmd, file] = a.positional;
	if (cmd !== "put" || !file) fail("usageRevocations");
	const entry = new Uint8Array(readFileSync(resolve(io.cwd, file)));
	await withNode(a, io, async (c) => {
		await invoke(c, "admin.revocations.put", [entry]);
		io.err(msg(io.lang, "revocationAdded"));
	});
}

/** `key=value` and `limits.key=value` into a map; values as JSON, else text. */
export function configArgs(pairs: string[]): { [key: string]: Value } {
	const out: { [key: string]: Value } = {};
	for (const p of pairs) {
		const i = p.indexOf("=");
		if (i < 1) fail("keyValueExpected", { p });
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
			io.err(msg(io.lang, "configSaved"));
		} else fail("usageConfig");
	});
}

/** Export or deletion for a peer ID on this node (SPEC 14.4). */
async function privacy(a: Args, io: Io): Promise<void> {
	const [cmd, peer] = a.positional;
	if ((cmd !== "export" && cmd !== "delete") || !peer) fail("usagePrivacy");
	const id = parsePeerIdText(peer);
	await withNode(a, io, async (c) => io.out(show(await invoke(c, `admin.privacy.${cmd}`, [id]))));
}

const KIND_NAMES = ["call", "sink", "source", "duplex", "notify"];
const SCHEMA_KEYS = ["args", "input", "item", "result"];

/** Functions and streams of the node: name, kind and description from `$manifest` and `$describe` (SPEC 7). */
async function methods(a: Args, io: Io): Promise<void> {
	await withNode(a, io, async (c) => {
		const list = await remoteManifest(c);
		const described = plain(await describe(c).catch((e) => {
			throw callFailed("$describe", e);
		})) as Record<string, Record<string, unknown> | undefined>;
		const w = Math.max(0, ...list.map((m) => m.name.length));
		for (const m of [...list].sort((x, y) => (x.name < y.name ? -1 : 1))) {
			const d = described[m.name];
			io.out(`${m.name.padEnd(w)}  ${(KIND_NAMES[m.kind] ?? String(m.kind)).padEnd(6)}  ${typeof d?.["desc"] === "string" ? d["desc"] : ""}`.trimEnd());
			// --schema: the schemas from $describe (SPEC 7.2), one line each
			if (a.flags.has("schema")) for (const k of SCHEMA_KEYS) if (d?.[k] !== undefined) io.out(`    ${k.padEnd(6)}  ${JSON.stringify(d[k])}`);
		}
		io.err(msg(io.lang, "methodCount", { n: list.length }));
	});
}

async function callCmd(a: Args, io: Io): Promise<void> {
	const [m, ...args] = a.positional;
	if (!m) fail("methodMissing");
	await withNode(a, io, async (c) => io.out(show(await invoke(c, m, args.map(parseValue)))));
}

/** Commands under `node`, by the second word. */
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
	methods,
	call: callCmd,
};
