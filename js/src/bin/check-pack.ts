/**
 * Checks the npm package the way a user gets it (PLANUNG BA1). `npm pack` (its `prepack`
 * builds `dist/` first) writes the tarball, which goes as a copy into an empty project with
 * `"type": "module"`. There:
 * - plain JavaScript imports `alligator` and `alligator/browser` and makes one call between
 *   two nodes;
 * - the engine `alligator/bin/node` is resolved the way `alligator run` does it
 *   (`resolve_node_engine`) and started, then an own program with `runNode` and own methods;
 * - a small TypeScript file is type-checked against the `.d.ts`.
 * The tarball must hold only the compiled files, the README and the license files.
 *
 *   node src/bin/check-pack.ts [--keep]        (npm run check:pack)
 *
 * Needs the npm registry (or npm's cache) for the dependencies. Listens on 127.0.0.1 only.
 * `--keep` leaves the temporary folder for a look.
 */
import { execFileSync, spawn, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const js = fileURLToPath(new URL("../..", import.meta.url));

/** npm with arguments: through `npm_execpath` when started by `npm run`, else from PATH. */
function npm(args: string[], cwd: string): string {
	const cli = process.env.npm_execpath;
	const opts: ExecFileSyncOptionsWithStringEncoding = { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] };
	if (cli && /\.c?js$/.test(cli)) return execFileSync(process.execPath, [cli, ...args], opts);
	// npm is a .cmd on Windows, which Node starts only through a shell
	if (process.platform === "win32") return execFileSync("npm", args.map((a) => `"${a}"`), { ...opts, shell: true });
	return execFileSync("npm", args, opts);
}

/** Runs Node.js with arguments in `cwd`; stdout, or an error with stderr. */
function node(args: string[], cwd: string): string {
	return execFileSync(process.execPath, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Paths a tarball may hold: the compiled files without tests, README, licenses, package.json. */
export function allowedInPackage(path: string): boolean {
	if (["package.json", "README.md", "LICENSE-MIT", "LICENSE-APACHE"].includes(path)) return true;
	return /^dist\/[a-z0-9/-]+(?:\.d\.ts|\.js)$/.test(path) && !/\.test\.(?:d\.ts|js)$/.test(path);
}

/** Paths every tarball must hold: one per entry of `exports`, README and licenses. */
export const REQUIRED_IN_PACKAGE = [
	"README.md",
	"LICENSE-MIT",
	"LICENSE-APACHE",
	"dist/main.js",
	"dist/main.d.ts",
	"dist/browser.js",
	"dist/browser.d.ts",
	"dist/bin/node.js",
];

/** The entry of `npm pack --json`: an array before npm 12, an object by package name since. */
export function packResult(out: string): { filename: string; files: { path: string }[] } {
	const parsed = JSON.parse(out.slice(Math.max(0, out.search(/^[[{]/m)))) as unknown;
	const first = Array.isArray(parsed) ? parsed[0] : Object.values(parsed as object)[0];
	return first as { filename: string; files: { path: string }[] };
}

/** The user's program: plain JavaScript, a call between two nodes in one process. */
const HELLO = `import { call, closeRpc, connectHello, createIdentity, createService, serveNode, serveRpc } from "alligator";
import { parsePeerIdText, peerIdText } from "alligator/browser";

const seed = (b) => new Uint8Array(32).fill(b);
const service = createService([{ name: "hello", id: 8, handler: (c) => "Hello, " + c.args[0] + "!" }]);
const server = serveNode(service, { accept: { handshake: { profile: "pq", appKey: "check-pack", seed: seed(2) } } });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const remote = createIdentity(seed(2), "pq").peerId;
const hs = { profile: "pq", appKey: "check-pack", seed: seed(1), remote };
const conn = serveRpc(await connectHello({ host: "127.0.0.1", port: server.address().port }, hs, { features: 0n, tokenRefs: [] }), undefined);
console.log(await call(conn, "hello", ["npm"]));
const text = peerIdText(remote);
console.log(peerIdText(parsePeerIdText(text)) === text ? "peer id ok" : "peer id wrong");
closeRpc(conn);
server.close();
`;

/** An own program as in a service from `alligator new`: a node with own methods. */
const PROGRAM = `import { KIND, runNode } from "alligator";

const methods = [{ name: "hello", id: 8, kind: KIND.call, handler: (c) => "Hello, " + c.args[0] + "!" }];
const node = await runNode(process.argv[2], { methods });
console.log(JSON.stringify({ peer: node.peer, methods: methods.length }));
`;

/** TypeScript against the `.d.ts`; the expected error fails if the types were `any`. */
const TYPED = `import { call, createService, type RpcConn, type ServiceMethod } from "alligator";
import type { BrowserIdentity } from "alligator/browser";

const methods: ServiceMethod[] = [{ name: "hello", id: 8, handler: (c) => "Hello, " + String(c.args[0]) + "!" }];
export const service = createService(methods);
export const hello = (conn: RpcConn): Promise<unknown> => call(conn, "hello", ["npm"]);
export type Id = BrowserIdentity;
// @ts-expect-error a number is no list of methods
createService(1);
`;

/** The script of `resolve_node_engine` (rust/src/engine.rs), which `alligator run` uses. */
const RESOLVE_ENGINE = "import { fileURLToPath } from 'node:url'; process.stdout.write(fileURLToPath(import.meta.resolve('alligator/bin/node')))";

/** Starts a program with the node.json, reads its first line as JSON, then stops it. */
async function startNode(program: string, project: string): Promise<{ peer?: string; methods?: number }> {
	const child = spawn(process.execPath, [program, join("n", "node.json")], { cwd: project, stdio: ["ignore", "pipe", "pipe"] });
	let err = "";
	child.stderr.on("data", (b: Buffer) => (err += b.toString()));
	const timer = setTimeout(() => child.kill(), 30_000);
	try {
		for await (const line of createInterface({ input: child.stdout })) return JSON.parse(line) as { peer?: string; methods?: number };
		throw new Error(`${program} ended without a start line: ${err.trim()}`);
	} finally {
		clearTimeout(timer);
		child.kill();
	}
}

const same = (a: string, b: string) => {
	const norm = (p: string) => (process.platform === "win32" ? realpathSync(p).toLowerCase() : realpathSync(p));
	return norm(a) === norm(b);
};

/** Packs, installs and tries the package; returns what it checked, one line each. */
export async function checkPack(keep = false): Promise<string[]> {
	const tmp = mkdtempSync(join(tmpdir(), "alligator-pack-"));
	const done: string[] = [];
	try {
		const packed = packResult(npm(["pack", "--json", "--pack-destination", tmp], js));
		const paths = packed.files.map((f) => f.path);
		const wrong = paths.filter((p) => !allowedInPackage(p));
		if (wrong.length) throw new Error(`files that do not belong in the package: ${wrong.join(", ")}`);
		const missing = REQUIRED_IN_PACKAGE.filter((p) => !paths.includes(p));
		if (missing.length) throw new Error(`missing in the package: ${missing.join(", ")}`);
		done.push(`${packed.filename}: ${paths.length} files, only dist/, README and licenses`);

		const project = join(tmp, "project");
		mkdirSync(join(project, "n"), { recursive: true });
		writeFileSync(join(project, "package.json"), JSON.stringify({ name: "check-pack", version: "0.0.0", private: true, type: "module" }, null, 2) + "\n");
		npm(["install", join(tmp, packed.filename), "--no-audit", "--no-fund", "--prefer-offline"], project);
		const installed = join(project, "node_modules", "alligator");
		if (lstatSync(installed).isSymbolicLink()) throw new Error("npm linked the package instead of copying it");
		done.push("installed as a copy into a project with type module");

		writeFileSync(join(project, "hello.js"), HELLO);
		const out = node(["hello.js"], project).trim().split(/\r?\n/);
		if (out.join("|") !== "Hello, npm!|peer id ok") throw new Error(`hello.js printed: ${out.join(" | ")}`);
		done.push("alligator and alligator/browser: imported as JavaScript, one call answered");

		const engine = node(["--input-type=module", "-e", RESOLVE_ENGINE], project);
		if (!same(engine, join(installed, "dist", "bin", "node.js"))) throw new Error(`alligator/bin/node resolves to ${engine}`);
		writeFileSync(join(project, "n", "node.seed"), randomBytes(32).toString("hex") + "\n");
		const cfg = { v: 1, seed: "node.seed", appKey: "check-pack", profile: "classic", listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, local: false, connect: false };
		writeFileSync(join(project, "n", "node.json"), JSON.stringify(cfg, null, 2) + "\n");
		const started = await startNode(engine, project);
		if (!started.peer || started.methods !== 0) throw new Error(`the engine reported ${JSON.stringify(started)}`);
		done.push("alligator/bin/node: found like alligator run does, started");
		writeFileSync(join(project, "main.js"), PROGRAM);
		const own = await startNode("main.js", project);
		if (own.peer !== started.peer || own.methods !== 1) throw new Error(`the own program reported ${JSON.stringify(own)}`);
		done.push("an own program with runNode and own methods: started as the same node");

		writeFileSync(join(project, "typed.ts"), TYPED);
		const tsconfig = {
			compilerOptions: { strict: true, module: "nodenext", target: "es2024", noEmit: true, types: ["node"], typeRoots: [join(js, "node_modules", "@types")] },
			files: ["typed.ts"],
		};
		writeFileSync(join(project, "tsconfig.json"), JSON.stringify(tsconfig, null, 2) + "\n");
		try {
			node([join(js, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], project);
		} catch (e) {
			throw new Error(`the .d.ts do not type-check: ${(e as { stdout?: string }).stdout ?? e}`);
		}
		done.push("the .d.ts type-check in a TypeScript project");
		return done;
	} finally {
		if (keep) console.log(`kept: ${tmp}`);
		else rmSync(tmp, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		for (const line of await checkPack(process.argv.includes("--keep"))) console.log(`ok  ${line}`);
	} catch (e) {
		console.error(`check-pack: ${(e as Error).message}`);
		process.exit(1);
	}
}
