/**
 * Commands of `alligator` for roots and tokens (PLANUNG 9.3, step 3.1; SPEC 8, 11).
 * Everything runs in the local Node process; keys never leave it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	type RunningNode,
	checkNodeConfig,
	configSummary,
	isAlligatorError,
	loadNodeConfig,
	attenuateToken,
	createRoot,
	decodeSequence,
	decryptRootFile,
	encodeValue,
	encryptRootFile,
	fromHex,
	inspectToken,
	issueToken,
	parsePeerIdText,
	parseRootIdText,
	parseTokenText,
	type Profile,
	type Root,
	rootIdProfile,
	rootIdText,
	signRevocation,
	tokenExpiry,
	tokenText,
	toHex,
	verifyRevocation,
	verifySeal,
} from "@alligator/core";
import { type Args, many, one, parseArgs, parseExpiry } from "./args.ts";
import { errorText, fail, type Lang, msg } from "./i18n.ts";
import { NODE_COMMANDS } from "./node.ts";
import { runCmd } from "./start.ts";
import { TICKET_COMMANDS } from "./ticket.ts";

/** Input and output; replaced in tests. */
export type Io = {
	cwd: string;
	out: (s: string) => void;
	err: (s: string) => void;
	/** Read the passphrase (`confirm`: ask twice). */
	passphrase: (prompt: string, confirm?: boolean) => Promise<string>;
	now: () => Date;
	random: (n: number) => Uint8Array;
	/** Language of the output for people (i18n.ts). */
	lang: Lang;
	/** `alligator run`: the node is running (main.ts stops it on Ctrl+C, tests themselves). */
	started?: (n: RunningNode) => void;
};

/** Maximum lifetime of a token (SPEC 8.3). */
const MAX_DAYS = 90;
const DEFAULT_ROOT_FILE = "root.root";



function readRoot(a: Args, io: Io): { path: string } {
	return { path: resolve(io.cwd, one(a, "file") ?? DEFAULT_ROOT_FILE) };
}

async function openRoot(a: Args, io: Io): Promise<{ root: Root; path: string }> {
	const { path } = readRoot(a, io);
	if (!existsSync(path)) fail("rootFileMissing", { path });
	const root = decryptRootFile(readFileSync(path), await io.passphrase(msg(io.lang, "rootPassphrase")));
	return { root, path };
}

/** Root ID from `--root` (text or file) or from `root.root.id`. */
function rootIdArg(a: Args, io: Io): Uint8Array {
	const v = one(a, "root") ?? DEFAULT_ROOT_FILE + ".id";
	const p = resolve(io.cwd, v);
	const s = existsSync(p) ? readFileSync(p, "utf8").trim() : v;
	if (!one(a, "root") && !existsSync(p)) fail("rootIdMissing");
	return parseRootIdText(s);
}

function writeOut(a: Args, io: Io, s: string): void {
	const out = one(a, "out");
	if (out) {
		writeFileSync(resolve(io.cwd, out), s + "\n");
		io.err(msg(io.lang, "written", { path: out }));
	} else io.out(s);
}

function readTokenFile(path: string, io: Io) {
	return parseTokenText(readFileSync(resolve(io.cwd, path), "utf8"));
}

function fmtDate(io: Io, d: Date | undefined): string {
	return d ? d.toISOString().replace(/\.\d{3}Z$/, "Z") : msg(io.lang, "noExpiry");
}

async function rootInit(a: Args, io: Io): Promise<void> {
	const { path } = readRoot(a, io);
	if (existsSync(path)) fail("exists", { path });
	const profile: Profile = a.flags.has("classic") ? "classic" : "pq";
	if (a.flags.has("classic") && a.flags.has("pq")) fail("pqOrClassic");
	const pass = await io.passphrase(msg(io.lang, "newPassphrase"), true);
	if (pass.length < 12) fail("passphraseShort");
	const root = createRoot(io.random(32), profile);
	writeFileSync(path, encryptRootFile(root, pass), { flag: "wx", mode: 0o600 });
	writeFileSync(path + ".id", rootIdText(root.rootId) + "\n");
	io.err(msg(io.lang, "rootCreated", { profile, path }));
	io.out(rootIdText(root.rootId));
}

async function rootShow(a: Args, io: Io): Promise<void> {
	const { root } = await openRoot(a, io);
	io.out(msg(io.lang, "rootShowProfile", { profile: root.profile }));
	io.out(msg(io.lang, "rootShowId", { id: rootIdText(root.rootId) }));
}

async function tokenIssue(a: Args, io: Io): Promise<void> {
	const [peer] = a.positional;
	if (!peer) fail("holderMissing");
	const holder = parsePeerIdText(peer);
	const now = io.now();
	const expires = parseExpiry(one(a, "expires") ?? `${MAX_DAYS}d`, now);
	if (expires.getTime() <= now.getTime()) fail("expiryPast");
	if (expires.getTime() - now.getTime() > MAX_DAYS * 86_400_000) fail("expiryMax", { days: MAX_DAYS });
	const { root } = await openRoot(a, io);
	const t = await issueToken(root, { holder, rights: many(a, "right"), prefixes: many(a, "prefix"), groups: many(a, "group"), expires });
	io.err(msg(io.lang, "tokenIssued", { peer, until: fmtDate(io, expires), bytes: t.token.length, seal: t.seal ? msg(io.lang, "plusSeal") : "" }));
	writeOut(a, io, tokenText(t));
}

async function tokenShow(a: Args, io: Io): Promise<void> {
	const [file] = a.positional;
	if (!file) fail("tokenFileMissing");
	const t = readTokenFile(file, io);
	const rootId = rootIdArg(a, io);
	const info = await inspectToken(t.token, rootId);
	io.out(msg(io.lang, "tokenRoot", { id: rootIdText(rootId) }));
	io.out(msg(io.lang, "tokenSize", { bytes: t.token.length, blocks: info.blocks.length }));
	io.out(msg(io.lang, "tokenExpiry", { date: fmtDate(io, tokenExpiry(info)) }));
	if (rootIdProfile(rootId) === "pq") {
		const ok = !!t.seal && !!t.rootPqKey && verifySeal(rootId, t.rootPqKey, info.blocks[0]!.revocationId, t.seal);
		io.out(msg(io.lang, ok ? "tokenSealValid" : t.seal ? "tokenSealInvalid" : "tokenSealMissing"));
	}
	info.blocks.forEach((b, i) => {
		io.out(msg(io.lang, "tokenBlock", { i, kind: msg(io.lang, i === 0 ? "blockAuthority" : "blockAttenuation"), version: b.version, id: toHex(b.revocationId) }));
		for (const line of b.code.split("\n")) io.out(`  ${line.trim()}`);
	});
}

async function tokenAttenuate(a: Args, io: Io): Promise<void> {
	const [file] = a.positional;
	if (!file) fail("tokenFileMissing");
	const t = readTokenFile(file, io);
	const only = many(a, "only");
	const exp = one(a, "expires");
	const out = await attenuateToken(t.token, rootIdArg(a, io), { only, expires: exp ? parseExpiry(exp, io.now()) : undefined });
	writeOut(a, io, tokenText({ ...t, token: out }));
}

async function tokenRevoke(a: Args, io: Io): Promise<void> {
	const [what] = a.positional;
	if (!what) fail("revokeWhatMissing");
	const { root, path } = await openRoot(a, io);
	let revocationId: Uint8Array;
	let until = 0;
	const tokenPath = resolve(io.cwd, what);
	if (existsSync(tokenPath)) {
		const info = await inspectToken(readTokenFile(what, io).token, root.rootId);
		const block = Number(one(a, "block") ?? 0);
		const b = info.blocks[block];
		if (!b) fail("blockMissing", { n: block });
		revocationId = b.revocationId;
		const exp = tokenExpiry(info);
		if (exp) until = Math.ceil(exp.getTime() / 1000);
	} else if (/^[0-9a-f]{128}$/i.test(what)) {
		revocationId = fromHex(what.toLowerCase());
	} else fail("neitherFileNorId", { what });
	const untilArg = one(a, "until");
	if (untilArg) until = Math.ceil(parseExpiry(untilArg, io.now()).getTime() / 1000);
	const logPath = path + ".revocations";
	const log = existsSync(logPath) ? decodeSequence(readFileSync(logPath)) : [];
	const entries = log.map((e) => verifyRevocation(e as Uint8Array, root.rootId, root.mldsa?.publicKey));
	if (entries.some((e) => toHex(e.revocationId) === toHex(revocationId))) fail("alreadyRevoked");
	const seq = entries.length + 1;
	const entry = signRevocation(root, seq, revocationId, until);
	writeFileSync(logPath, encodeValue(entry), { flag: "a" });
	const out = one(a, "out") ?? `revocation-${seq}.rev`;
	writeFileSync(resolve(io.cwd, out), entry);
	io.err(msg(io.lang, "revoked", { seq, bytes: entry.length, until: until === 0 ? msg(io.lang, "forever") : fmtDate(io, new Date(until * 1000)), path: out }));
	io.out(toHex(revocationId));
}

async function nodeInit(a: Args, io: Io): Promise<void> {
	const dir = resolve(io.cwd, one(a, "dir") ?? ".");
	const files = ["node.seed", "node.json", "access.datalog"].map((f) => resolve(dir, f));
	const there = files.filter((f) => existsSync(f));
	if (there.length) fail("nodeFilesExist", { files: there.join(", ") });
	const roots = many(a, "root").map((r) => {
		const p = resolve(io.cwd, r);
		return existsSync(p) ? readFileSync(p, "utf8").trim() : r;
	});
	const json = {
		v: 1,
		seed: "node.seed",
		appKey: one(a, "app-key"),
		profile: one(a, "profile") ?? "pq",
		listen: many(a, "listen").length ? many(a, "listen") : ["/ip4/0.0.0.0/tcp/4100"],
		roots,
		mode: "closed",
		access: "access.datalog",
	};
	const { issues } = checkNodeConfig(json);
	if (issues.length) throw new Error(issues.map((x) => `${x.path}: ${x.message}`).join("; "));
	mkdirSync(dir, { recursive: true });
	writeFileSync(files[0]!, toHex(io.random(32)) + "\n", { flag: "wx", mode: 0o600 });
	writeFileSync(files[1]!, JSON.stringify(json, null, 2) + "\n", { flag: "wx" });
	writeFileSync(files[2]!, msg(io.lang, "accessTemplate"), { flag: "wx" });
	io.err(msg(io.lang, "nodeCreated", { dir }));
	io.out(configSummary(await loadNodeConfig(files[1]!)));
}

async function nodeCheck(a: Args, io: Io): Promise<void> {
	const path = resolve(io.cwd, a.positional[0] ?? "node.json");
	try {
		io.out(configSummary(await loadNodeConfig(path)));
	} catch (e) {
		if (isAlligatorError(e, "config")) throw new Error((e as Error).message);
		throw e;
	}
}

const COMMANDS: Record<string, (a: Args, io: Io) => Promise<void>> = {
	"node init": nodeInit,
	"node check": nodeCheck,
	"root init": rootInit,
	"root show": rootShow,
	"token issue": tokenIssue,
	"token show": tokenShow,
	"token attenuate": tokenAttenuate,
	"token revoke": tokenRevoke,
	...TICKET_COMMANDS,
};

/** Runs a command; returns the exit code. */
export async function run(argv: string[], io: Io): Promise<number> {
	try {
		const a = parseArgs(argv);
		const lang = one(a, "lang");
		if (lang !== undefined) {
			if (lang !== "de" && lang !== "en") fail("langUnknown");
			io = { ...io, lang };
		}
		const [group, cmd, ...rest] = a.positional;
		if (group === "run" && !a.flags.has("help")) {
			await runCmd({ ...a, positional: a.positional.slice(1) }, io);
			return 0;
		}
		const node = group === "node" && cmd !== undefined && Object.hasOwn(NODE_COMMANDS, cmd) ? NODE_COMMANDS[cmd] : undefined;
		const f = COMMANDS[`${group} ${cmd}`] ?? node;
		if (!f || a.flags.has("help")) {
			io.out(msg(io.lang, "help", { days: MAX_DAYS }));
			return f || !group ? 0 : 2;
		}
		await f({ ...a, positional: rest }, io);
		return 0;
	} catch (e) {
		io.err(msg(io.lang, "error", { text: errorText(io.lang, e) }));
		return 1;
	}
}
