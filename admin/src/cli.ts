/**
 * Commands of `alligator-admin` for roots and tokens (PLANUNG 9.3, step 3.1; SPEC 8, 11).
 * Everything runs in the local Node process; keys never leave it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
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
import { NODE_COMMANDS } from "./node.ts";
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
};

/** Maximum lifetime of a token (SPEC 8.3). */
const MAX_DAYS = 90;
const DEFAULT_ROOT_FILE = "root.root";

const HELP = `alligator-admin – Roots, Tokens, Tickets und Knoten für Alligator v2

  root init [--pq | --classic] [--file root.root]
        Root-Schlüssel erzeugen; die Datei ist mit einer Passphrase verschlüsselt,
        daneben <datei>.id mit der öffentlichen Root-ID
  root show [--file root.root]
        Root-ID und Profil anzeigen (braucht die Passphrase)

  token issue <peer-id> [--right m]… [--prefix p.]… [--group g]… [--expires 90d] [--out datei]
        Token für einen Peer ausstellen (höchstens ${MAX_DAYS} Tage; im Profil pq mit Siegel)
  token show <datei> [--root <root-id|datei.id>]
        Token prüfen und anzeigen: Blöcke, Ablauf, Siegel, Revocation-IDs
  token attenuate <datei> [--only m | --only p.]… [--expires 1d] [--out datei] [--root …]
        eingeschränkte Kopie erzeugen (braucht keinen Root-Schlüssel)
  token revoke <datei|revocation-id> [--block n] [--bis datum] [--out datei] [--file root.root]
        Widerruf signieren; er wird in <root-datei>.revocations gesammelt

  ticket create [node.json] [--addr /ip4/203.0.113.7/tcp/4100]… [--static-ek] [--qr [--light]] [--out datei]
        Ticket (alg1…) eines Knotens zum Teilen; ohne --addr die Listen-Adressen außer 0.0.0.0/::
  ticket show <ticket|datei> [--qr [--light]]
        Ticket prüfen und anzeigen; --qr als QR-Code im Terminal (--light für helle Terminals)

  node init --app-key k [--profile pq|classic] [--listen /ip4/0.0.0.0/tcp/4100]… [--root <root-id|datei.id>]… [--dir .]
        node.seed, node.json und access.datalog für einen Knoten anlegen (überschreibt nichts)
  node check [node.json]
        Konfiguration mit Seed und access.datalog prüfen; alle Fehler auf einmal

  Laufender Knoten (Admin-API, SPEC 11.1). Ziel: --node node.json (lokal, ohne Token)
  oder --peer <peer-id> --addr host:port --token datei… --app-key k [--profile classic]
  (über das Netz mit der eigenen Identität admin.seed); ohne Ziel das aus „node connect“.
  node whoami                    eigene Peer-ID (legt admin.seed an), für „token issue“
  node connect <ziel>            Ziel prüfen und in admin.target.json merken
  node status | peers [--live] | log [--since 1h] [--live]
  node roots ls | add <root-id|datei.id> [--pq-key hex|datei] | remove <root-id>
  node groups ls | set <name> [--right m]… [--prefix p.]… | remove <name>
  node tokens ls | put <datei> | remove <token-ref>
  node revocations put <datei.rev>
  node config get | set schlüssel=wert…   (z. B. mode=open limits.admissionS=5)
  node privacy export | delete <peer-id>   Auskunft bzw. Löschung (SPEC 14.4)
  node call <methode> [arg…]     Argumente als JSON, hex:… für Bytes, sonst Text

Passphrase: ALLIGATOR_PASSPHRASE oder Eingabe im Terminal.`;

function readRoot(a: Args, io: Io): { path: string } {
	return { path: resolve(io.cwd, one(a, "file") ?? DEFAULT_ROOT_FILE) };
}

async function openRoot(a: Args, io: Io): Promise<{ root: Root; path: string }> {
	const { path } = readRoot(a, io);
	if (!existsSync(path)) throw new Error(`Root-Datei fehlt: ${path} (zuerst „root init“)`);
	const root = decryptRootFile(readFileSync(path), await io.passphrase("Passphrase des Roots: "));
	return { root, path };
}

/** Root ID from `--root` (text or file) or from `root.root.id`. */
function rootIdArg(a: Args, io: Io): Uint8Array {
	const v = one(a, "root") ?? DEFAULT_ROOT_FILE + ".id";
	const p = resolve(io.cwd, v);
	const s = existsSync(p) ? readFileSync(p, "utf8").trim() : v;
	if (!one(a, "root") && !existsSync(p)) throw new Error("Root-ID fehlt: --root <root-id> angeben");
	return parseRootIdText(s);
}

function writeOut(a: Args, io: Io, s: string): void {
	const out = one(a, "out");
	if (out) {
		writeFileSync(resolve(io.cwd, out), s + "\n");
		io.err(`geschrieben: ${out}`);
	} else io.out(s);
}

function readTokenFile(path: string, io: Io) {
	return parseTokenText(readFileSync(resolve(io.cwd, path), "utf8"));
}

function fmtDate(d: Date | undefined): string {
	return d ? d.toISOString().replace(/\.\d{3}Z$/, "Z") : "kein Ablauf";
}

async function rootInit(a: Args, io: Io): Promise<void> {
	const { path } = readRoot(a, io);
	if (existsSync(path)) throw new Error(`${path} gibt es schon; nichts überschrieben`);
	const profile: Profile = a.flags.has("classic") ? "classic" : "pq";
	if (a.flags.has("classic") && a.flags.has("pq")) throw new Error("--pq oder --classic, nicht beides");
	const pass = await io.passphrase("Neue Passphrase: ", true);
	if (pass.length < 12) throw new Error("Passphrase zu kurz (mindestens 12 Zeichen)");
	const root = createRoot(io.random(32), profile);
	writeFileSync(path, encryptRootFile(root, pass), { flag: "wx", mode: 0o600 });
	writeFileSync(path + ".id", rootIdText(root.rootId) + "\n");
	io.err(`Root angelegt (Profil ${profile}): ${path}`);
	io.out(rootIdText(root.rootId));
}

async function rootShow(a: Args, io: Io): Promise<void> {
	const { root } = await openRoot(a, io);
	io.out(`profil  ${root.profile}`);
	io.out(`root-id ${rootIdText(root.rootId)}`);
}

async function tokenIssue(a: Args, io: Io): Promise<void> {
	const [peer] = a.positional;
	if (!peer) throw new Error("Peer-ID des Holders fehlt");
	const holder = parsePeerIdText(peer);
	const now = io.now();
	const expires = parseExpiry(one(a, "expires") ?? `${MAX_DAYS}d`, now);
	if (expires.getTime() <= now.getTime()) throw new Error("Ablauf liegt in der Vergangenheit");
	if (expires.getTime() - now.getTime() > MAX_DAYS * 86_400_000) throw new Error(`höchstens ${MAX_DAYS} Tage (SPEC 8.3)`);
	const { root } = await openRoot(a, io);
	const t = await issueToken(root, { holder, rights: many(a, "right"), prefixes: many(a, "prefix"), groups: many(a, "group"), expires });
	io.err(`Token für ${peer}, gültig bis ${fmtDate(expires)}, ${t.token.length} Byte${t.seal ? " + Siegel" : ""}`);
	writeOut(a, io, tokenText(t));
}

async function tokenShow(a: Args, io: Io): Promise<void> {
	const [file] = a.positional;
	if (!file) throw new Error("Token-Datei fehlt");
	const t = readTokenFile(file, io);
	const rootId = rootIdArg(a, io);
	const info = await inspectToken(t.token, rootId);
	io.out(`root     ${rootIdText(rootId)}`);
	io.out(`größe    ${t.token.length} Byte, ${info.blocks.length} Block/Blöcke`);
	io.out(`ablauf   ${fmtDate(tokenExpiry(info))}`);
	if (rootIdProfile(rootId) === "pq") {
		const ok = !!t.seal && !!t.rootPqKey && verifySeal(rootId, t.rootPqKey, info.blocks[0]!.revocationId, t.seal);
		io.out(`siegel   ${ok ? "gültig" : t.seal ? "UNGÜLTIG" : "fehlt (im Profil pq gewährt das Token so keine Rechte)"}`);
	}
	info.blocks.forEach((b, i) => {
		io.out(`\nblock ${i} (${i === 0 ? "authority" : "einschränkung"}, version ${b.version}, revocation-id ${toHex(b.revocationId)})`);
		for (const line of b.code.split("\n")) io.out(`  ${line.trim()}`);
	});
}

async function tokenAttenuate(a: Args, io: Io): Promise<void> {
	const [file] = a.positional;
	if (!file) throw new Error("Token-Datei fehlt");
	const t = readTokenFile(file, io);
	const only = many(a, "only");
	const exp = one(a, "expires");
	const out = await attenuateToken(t.token, rootIdArg(a, io), { only, expires: exp ? parseExpiry(exp, io.now()) : undefined });
	writeOut(a, io, tokenText({ ...t, token: out }));
}

async function tokenRevoke(a: Args, io: Io): Promise<void> {
	const [what] = a.positional;
	if (!what) throw new Error("Token-Datei oder Revocation-ID fehlt");
	const { root, path } = await openRoot(a, io);
	let revocationId: Uint8Array;
	let until = 0;
	const tokenPath = resolve(io.cwd, what);
	if (existsSync(tokenPath)) {
		const info = await inspectToken(readTokenFile(what, io).token, root.rootId);
		const block = Number(one(a, "block") ?? 0);
		const b = info.blocks[block];
		if (!b) throw new Error(`Block ${block} gibt es nicht`);
		revocationId = b.revocationId;
		const exp = tokenExpiry(info);
		if (exp) until = Math.ceil(exp.getTime() / 1000);
	} else if (/^[0-9a-f]{128}$/i.test(what)) {
		revocationId = fromHex(what.toLowerCase());
	} else throw new Error(`weder Datei noch Revocation-ID: ${what}`);
	const untilArg = one(a, "bis");
	if (untilArg) until = Math.ceil(parseExpiry(untilArg, io.now()).getTime() / 1000);
	const logPath = path + ".revocations";
	const log = existsSync(logPath) ? decodeSequence(readFileSync(logPath)) : [];
	const entries = log.map((e) => verifyRevocation(e as Uint8Array, root.rootId, root.mldsa?.publicKey));
	if (entries.some((e) => toHex(e.revocationId) === toHex(revocationId))) throw new Error("schon widerrufen");
	const seq = entries.length + 1;
	const entry = signRevocation(root, seq, revocationId, until);
	writeFileSync(logPath, encodeValue(entry), { flag: "a" });
	const out = one(a, "out") ?? `revocation-${seq}.rev`;
	writeFileSync(resolve(io.cwd, out), entry);
	io.err(`Widerruf ${seq} signiert (${entry.length} Byte, gilt bis ${until === 0 ? "immer" : fmtDate(new Date(until * 1000))}): ${out}`);
	io.out(toHex(revocationId));
}

const ACCESS_TEMPLATE = `// Lokale Gruppenrechte dieses Knotens (SPEC 8.4, 8.9).
// Das Token bestätigt nur die Gruppe; welche Methoden sie aufrufen darf, steht hier.
// Erlaubt sind nur group_right("gruppe", "methode"); und group_prefix("gruppe", "präfix");

// group_prefix("admins", "admin.");
`;

async function nodeInit(a: Args, io: Io): Promise<void> {
	const dir = resolve(io.cwd, one(a, "dir") ?? ".");
	const files = ["node.seed", "node.json", "access.datalog"].map((f) => resolve(dir, f));
	const there = files.filter((f) => existsSync(f));
	if (there.length) throw new Error(`gibt es schon, nichts überschrieben: ${there.join(", ")}`);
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
	writeFileSync(files[2]!, ACCESS_TEMPLATE, { flag: "wx" });
	io.err(`Knoten angelegt in ${dir} (node.seed nie einchecken)`);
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
		const [group, cmd, ...rest] = a.positional;
		const node = group === "node" && cmd !== undefined && Object.hasOwn(NODE_COMMANDS, cmd) ? NODE_COMMANDS[cmd] : undefined;
		const f = COMMANDS[`${group} ${cmd}`] ?? node;
		if (!f || a.flags.has("help")) {
			io.out(HELP);
			return f || !group ? 0 : 2;
		}
		await f({ ...a, positional: rest }, io);
		return 0;
	} catch (e) {
		io.err(`Fehler: ${(e as Error).message}`);
		return 1;
	}
}
