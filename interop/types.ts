/**
 * `alligator types` in all three languages (PLANUNG PN1): three services from `alligator new`
 * run, one as it was created, one with the methods of `types/forms.ts` (every form of a
 * schema, streams in every direction, names and descriptions that try to break out) and one
 * that changes after its files were made (`types/versions.ts`). For each language the files are generated over TCP by an invited node, the tools of the language
 * accept them as they are (format, strict checks, no code in the documentation of Rust), and a
 * small program built with them (`types/caller.*`) calls the services, by their peer IDs and by
 * their names in node.json. The same node gives the
 * same file again, and `--check` finds a file that is out of date.
 *
 *   node interop/types.ts [--only rust,ts,go]
 *
 * Needs `npm ci` in js/, and the npm registry or npm's cache. Listens on 127.0.0.1 only.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const slashes = (p: string) => p.replaceAll("\\", "/");
const exe = process.platform === "win32" ? ".exe" : "";
const alligatorBin = join(root, `target/debug/alligator${exe}`);
type Lang = "rust" | "ts" | "go";
const only = process.argv[2] === "--only" ? process.argv[3]!.split(",") : ["rust", "ts", "go"];
const langs = (["rust", "ts", "go"] as Lang[]).filter((l) => only.includes(l));

const tmp = mkdtempSync(join(tmpdir(), "alligator-types-"));
const project = join(tmp, "my-stack");
// the same target folder as interop/new.ts: the library is built only once
const target = join(root, "target", "new-service");
const env = { ...process.env, ALLIGATOR_HOME: join(tmp, "home"), ALLIGATOR_PASSPHRASE: "only-for-this-check", ALLIGATOR_LANG: "en", CARGO_TARGET_DIR: target };

const running = new Set<ChildProcess>();
process.on("exit", () => {
	for (const c of running) c.kill();
	rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** npm is a .cmd on Windows, which only cmd starts. */
const program = (cmd: string, args: readonly string[]): [string, string[]] => (cmd === "npm" && process.platform === "win32" ? ["cmd", ["/c", cmd, ...args]] : [cmd, [...args]]);

type Ended = { code: number | null; out: string; all: string };

function run(cwd: string, cmd: string, ...args: string[]): Promise<Ended> {
	return new Promise((done, fail) => {
		const c = spawn(...program(cmd, args), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let all = "";
		c.stdout.on("data", (b) => ((out += b), (all += b)));
		c.stderr.on("data", (b) => (all += b));
		c.on("error", fail);
		c.on("close", (code) => done({ code, out, all }));
	});
}

/** Runs a program to its end; its output only if it fails. */
async function sh(cwd: string, cmd: string, ...args: string[]): Promise<string> {
	const r = await run(cwd, cmd, ...args);
	if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} (exit ${r.code}):\n${r.all}`);
	return r.out;
}

function equal(what: string, got: unknown, want: unknown): void {
	if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

function write(path: string, text: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

type Service = { name: string; peer: string; addr: string; dir: string; child: ChildProcess };

/**
 * Creates a service with `alligator new`, on a free port and without mDNS. This check calls it
 * from one address more often than its limits allow (SPEC 9.2).
 */
async function create(name: string, methods?: string): Promise<void> {
	await sh(project, alligatorBin, "new", "service", name, "--lang", "ts", "--lib", root);
	const code = join(project, "services", name);
	const dir = join(project, "networks", "dev", name);
	const file = join(dir, "node.json");
	const settings = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ ...settings, listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, limits: { keyFetchesPerIp: 1000, handshakeRate: 100, datalogTimeMs: 1000 } }, null, 2));
	if (methods) copyFileSync(methods, join(code, "methods.ts"));
	await sh(code, "npm", "install", "--no-audit", "--no-fund");
}

/** Starts a service and waits for the line with its address. */
function start(name: string, version = "1"): Promise<Service> {
	const dir = join(project, "networks", "dev", name);
	const options = { cwd: join(project, "services", name), env: { ...env, SERVICE_VERSION: version } };
	const child = spawn(process.execPath, ["main.ts", join(dir, "node.json")], { ...options, stdio: ["ignore", "pipe", "inherit"] });
	running.add(child);
	return new Promise((done, fail) => {
		const s: Service = { name, peer: "", addr: "", dir, child };
		const timer = setTimeout(() => fail(new Error(`${name}: no start line after 20 s`)), 20_000);
		child.on("exit", (code) => fail(new Error(`${name}: ended with ${code}`)));
		createInterface({ input: child.stdout! }).on("line", (line) => {
			s.peer = /^Node (\S+) is running/.exec(line)?.[1] ?? s.peer;
			s.addr = /^Listening on (\S+)/.exec(line)?.[1] ?? s.addr;
			if (!s.peer || !s.addr) return;
			clearTimeout(timer);
			done(s);
		});
	});
}

function stop(s: Service): Promise<void> {
	return new Promise((done) => {
		s.child.removeAllListeners("exit");
		s.child.on("exit", () => (running.delete(s.child), done()));
		s.child.kill();
	});
}

const local = (s: Service) => `/ip4/127.0.0.1/tcp/${s.addr.split(":").at(-1)}`;

/** A node of the caller, admitted to the services by their invitations. */
async function caller(l: Lang, services: Service[]): Promise<string> {
	const dir = join(tmp, `node-${l}`);
	const file = join(dir, "node.json");
	for (const [i, s] of services.entries()) {
		const invite = (await sh(project, alligatorBin, "invite", "create", "--node", s.dir, "--group", "users", "--net")).split("\n")[0]!.trim();
		if (i === 0) await sh(project, alligatorBin, "node", "init", "--dir", dir, "--invite", invite);
		else await sh(project, alligatorBin, "invite", "accept", invite, file);
	}
	// the names of the services, for the calls without a peer ID (SA10)
	const peers: Record<string, string> = {};
	for (const s of services) peers[s.name] = (await sh(project, alligatorBin, "ticket", "create", join(s.dir, "node.json"), "--addr", local(s))).split("\n")[0]!.trim();
	const settings = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ ...settings, listen: [], mdns: false, peers }, null, 2));
	return file;
}

const FILES: Record<Lang, (service: string) => string> = { ts: (s) => `${s}.ts`, go: (s) => `${s}/${s}.go`, rust: (s) => `src/${s}.rs` };

/** Lets the tools of the language check the files and returns how the caller is started. */
const BUILD: Record<Lang, (dir: string, services: Service[]) => Promise<[string, string[]]>> = {
	ts: async (dir) => {
		copyFileSync(join(root, "interop/types/caller.ts"), join(dir, "caller.ts"));
		copyFileSync(join(project, "services", "greeter", "package.json"), join(dir, "package.json"));
		const options = { target: "es2024", lib: ["es2025"], module: "nodenext", types: ["node"], strict: true, noEmit: true, allowImportingTsExtensions: true, erasableSyntaxOnly: true, verbatimModuleSyntax: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, noUnusedLocals: true, noUnusedParameters: true, noImplicitReturns: true, noPropertyAccessFromIndexSignature: true };
		write(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: options, include: ["*.ts"] }));
		await sh(dir, "npm", "install", "--no-audit", "--no-fund");
		await sh(dir, "npm", "run", "check");
		return [process.execPath, ["caller.ts"]];
	},
	go: async (dir) => {
		copyFileSync(join(root, "interop/types/caller.go"), join(dir, "main.go"));
		write(join(dir, "go.mod"), `module example.com/caller\n\ngo 1.27\n\nrequire alligator.is/go v0.0.0\n\nreplace alligator.is/go => ${slashes(join(root, "go"))}\n`);
		equal("gofmt", await sh(dir, "gofmt", "-l", "."), "");
		await sh(dir, "go", "mod", "tidy");
		await sh(dir, "go", "vet", "./...");
		await sh(dir, "go", "build", "-o", `caller${exe}`, ".");
		return [join(dir, `caller${exe}`), []];
	},
	rust: async (dir, services) => {
		copyFileSync(join(root, "interop/types/caller.rs"), join(dir, "src/main.rs"));
		const [mods, files] = [services.map((s) => `pub mod ${s.name};\n`).join(""), services.map((s) => FILES.rust(s.name))];
		write(join(dir, "src/lib.rs"), `#![deny(warnings)]\n\n${mods}`);
		write(join(dir, "Cargo.toml"), `[package]\nname = "caller"\nversion = "0.1.0"\nedition = "2024"\npublish = false\n\n[dependencies]\nalligator = { package = "alligator-is", path = "${slashes(join(root, "rust"))}" }\ntokio = { version = "1", features = ["macros", "rt-multi-thread", "time"] }\n\n[workspace]\n`);
		copyFileSync(join(root, "Cargo.lock"), join(dir, "Cargo.lock"));
		for (const edition of ["2021", "2024"]) await sh(dir, "rustfmt", "--check", "--edition", edition, ...files);
		await sh(dir, "cargo", "build", "--quiet");
		// a description must not become a test of the documentation
		const tests = await sh(dir, "cargo", "test", "--quiet", "--doc");
		if (!tests.includes("running 0 tests")) throw new Error(`rust: code in the documentation:\n${tests}`);
		return [join(target, "debug", `caller${exe}`), []];
	},
};

async function check(l: Lang, services: Service[]): Promise<string> {
	const t0 = Date.now();
	const node = await caller(l, services);
	const dir = join(tmp, `caller-${l}`);
	const args: string[] = [];
	for (const s of services) {
		const from = ["--peer", s.peer, "--addr", s.addr, "--as", node];
		const out = join(dir, FILES[l](s.name));
		const types = (...more: string[]) => run(dir, alligatorBin, "types", ...from, "--lang", l, "--prefix", `${s.name}.`, ...more);
		mkdirSync(dir, { recursive: true });
		args.push(s.peer, local(s));
		if (s.name === "versions") {
			mkdirSync(dirname(out), { recursive: true });
			copyFileSync(join(old, FILES[l](s.name)), out);
			equal(`${l}, ${s.name}: --check of the file of the old version`, (await types("--out", out, "--check")).code, 1);
			continue;
		}
		const made = await types("--out", out);
		equal(`${l}, ${s.name}: ${made.all}`, made.code, 0);
		const text = readFileSync(out, "utf8");
		if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(text)) throw new Error(`${l}, ${s.name}: invisible characters`);
		equal(`${l}, ${s.name}: the same file again`, (await types()).out.trimEnd(), l === "go" ? text.trimEnd().replace(/^package .*$/m, `package ${s.name}`) : text.trimEnd());
		equal(`${l}, ${s.name}: --check`, (await types("--out", out, "--check")).code, 0);
		writeFileSync(out, text.replaceAll(`${s.name}.`, `${s.name}.old-`));
		equal(`${l}, ${s.name}: --check of an old file`, (await types("--out", out, "--check")).code, 1);
		writeFileSync(out, text);
	}
	const [cmd, first] = await BUILD[l](dir, services);
	equal(`${l}: caller`, (await sh(dir, cmd, ...first, node, ...args)).trim(), "ok");
	return `${l.padEnd(4)}  ok   generated, built and called in ${((Date.now() - t0) / 1000).toFixed(0)} s`;
}

for (const [cmd, args, cwd] of [["cargo", ["build", "--quiet", "-p", "alligator-is-cli"], root], ["npm", ["run", "build", "--silent"], join(root, "js")]] as const) {
	const r = spawnSync(...program(cmd, args), { cwd, stdio: "inherit" });
	if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
}
await sh(tmp, alligatorBin, "new", "project", "my-stack");
for (const name of ["greeter", "forms", "versions"]) await create(name, name === "greeter" ? undefined : join(root, `interop/types/${name}.ts`));
// the files of the old version, before the new one takes its place
const before = await start("versions");
const old = join(tmp, "old");
for (const l of langs) await sh(project, alligatorBin, "types", before.dir, "--lang", l, "--prefix", "versions.", "--out", join(old, FILES[l]("versions")));
await stop(before);
const services = [await start("greeter"), await start("forms"), await start("versions", "2")];
const results = await Promise.allSettled(langs.map((l) => check(l, services)));
let failed = false;
for (const [i, r] of results.entries()) {
	if (r.status === "rejected") failed = true;
	console.log(r.status === "fulfilled" ? r.value : `${langs[i]}  FAILED  ${(r.reason as Error).message}`);
}
process.exit(failed ? 1 : 0);
