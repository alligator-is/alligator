/**
 * Loading a node from the file system: node.json with seed file and access.datalog, checked
 * together; an error names every finding.
 */
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fromHex, toHex } from "./bytes.ts";
import { alligatorError } from "./errors.ts";
import { parseRootIdText } from "./roots.ts";
import { type NodeConfigFile, type ConfigIssue, type RootScope, rootEntryId } from "./config.ts";
import { checkNodeConfig } from "./config-check.ts";
import { type AccessFact, parseAccess } from "./config-access.ts";

// ---------------------------------------------------------------------------
// Loading from the file system

/**
 * A loaded and checked node: absolute path of node.json, the configuration, the seed, the
 * trusted roots (binary), the scopes of restricted roots and the local access facts.
 */
export type LoadedNode = {
	path: string;
	config: NodeConfigFile;
	seed: Uint8Array;
	roots: Uint8Array[];
	/** Scopes of restricted roots (PLANUNG BR1), in the order of `roots`. */
	scopes: Array<{ id: Uint8Array; scope: RootScope }>;
	access: AccessFact[];
	/** The seed file was missing and has just been created (`runNode`, SPEC 11.4). */
	newKey: boolean;
};

/** Error while loading; `issues` contains all findings. */
export type ConfigError = Error & { code: "config"; issues: ConfigIssue[] };

function configError(path: string, issues: ConfigIssue[]): ConfigError {
	const lines = issues.map((x) => `  ${x.path || "(file)"}: ${x.message}`);
	const e = alligatorError("config", `${path} is invalid:\n${lines.join("\n")}`) as ConfigError;
	e.issues = issues;
	return e;
}

/** Seed file: 64 hex characters, trailing whitespace allowed. */
export function parseSeedFile(text: string): Uint8Array | undefined {
	const t = text.trim();
	return /^[0-9a-fA-F]{64}$/.test(t) ? fromHex(t.toLowerCase()) : undefined;
}

/** Creates a seed file (0600) and never overwrites one: if another start was faster, its seed counts. */
async function createSeedFile(path: string): Promise<{ seed: Uint8Array | undefined; created: boolean }> {
	const seed = new Uint8Array(randomBytes(32));
	try {
		await writeFile(path, `${toHex(seed)}\n`, { flag: "wx", mode: 0o600 });
		return { seed, created: true };
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		return { seed: parseSeedFile(await readFile(path, "utf8")), created: false };
	}
}

/**
 * Loads `node.json` together with seed and `access.datalog` and checks everything; paths
 * relative to the file. `createSeed` (`runNode`): a missing seed file is created once
 * everything else is valid; `newKey` then says so.
 */
export async function loadNodeConfig(path: string, opts: { createSeed?: boolean } = {}): Promise<LoadedNode> {
	const abs = resolve(path);
	const rel = (p: string) => (isAbsolute(p) ? p : resolve(dirname(abs), p));
	let raw: unknown;
	try {
		raw = JSON.parse(await readFile(abs, "utf8"));
	} catch (e) {
		throw configError(path, [{ path: "", code: "format", message: `not valid JSON (${(e as Error).message})` }]);
	}
	const { config, issues } = checkNodeConfig(raw);
	if (!config) throw configError(path, issues);
	const more: ConfigIssue[] = [];
	let seed: Uint8Array | undefined;
	let newKey = false;
	const badSeed: ConfigIssue = { path: "seed", code: "format", message: "seed file must contain exactly 64 hex characters" };
	try {
		seed = parseSeedFile(await readFile(rel(config.seed), "utf8"));
		if (!seed) more.push(badSeed);
	} catch (e) {
		const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
		newKey = missing && opts.createSeed === true;
		if (!newKey) more.push({ path: "seed", code: "missing", message: missing ? `seed file missing: ${rel(config.seed)} (the node creates it at its first start)` : `seed file not readable: ${rel(config.seed)}` });
	}
	let access: AccessFact[] = [];
	if (config.access !== null) {
		try {
			access = parseAccess(await readFile(rel(config.access), "utf8"));
		} catch (e) {
			const msg = (e as Error).message;
			more.push({ path: "access", code: (e as { code?: string }).code === "access-syntax" ? "format" : "missing", message: (e as { code?: string }).code === "access-syntax" ? msg : `access.datalog not readable: ${rel(config.access)}` });
		}
	}
	if (more.length) throw configError(path, more);
	if (newKey) {
		const made = await createSeedFile(rel(config.seed)).catch((e: Error) => {
			throw configError(path, [{ path: "seed", code: "missing", message: `seed file missing and not creatable: ${rel(config.seed)} (${e.message})` }]);
		});
		if (!made.seed) throw configError(path, [badSeed]);
		seed = made.seed;
		newKey = made.created;
	}
	const roots = config.roots.map((e) => parseRootIdText(rootEntryId(e)));
	const scopes = config.roots.flatMap((e, i) => (typeof e === "string" ? [] : [{ id: roots[i]!, scope: e.scope }]));
	return { path: abs, config, seed: seed!, roots, scopes, access, newKey };
}
