/**
 * `alligator new app` as a user gets it (PLANUNG PN1, step 5): one project with a service and
 * an app each in Rust, TypeScript and Go, created with the library of this repository (`--lib`).
 * `alligator dev` runs the service; every app is formatted, built and passes its own tests, joins
 * with an invitation from `alligator invite create`, calls the service and starts again without
 * the invitation, with the same peer ID. Its key is only in the data folder of the user (here in
 * a temporary folder). Then a second installation takes an invitation with `mutual` and `confirm`:
 * the service is asked with the peer ID of the app, and it may call the app only after the line in
 * its access.datalog says so. At the end `alligator dev` starts the service and all apps together
 * (PLANUNG DA): each joins with an invitation that `dev` gets, and starts again after a change without one.
 *
 *   node interop/new-app.ts [--only rust,ts,go]
 *
 * Needs `npm ci` in js/, and the npm registry or npm's cache. Listens on 127.0.0.1 only.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createInvite, isCallError, nodeCall, parseMultiaddr, parsePeerIdText, peerIdText, runNode, type RunningNode } from "../js/src/main.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const alligatorBin = join(root, `target/debug/alligator${exe}`);
type Lang = "rust" | "ts" | "go";
const only = process.argv[2] === "--only" ? process.argv[3]!.split(",") : ["rust", "ts", "go"];
const langs = (["rust", "ts", "go"] as Lang[]).filter((l) => only.includes(l));

const tmp = mkdtempSync(join(tmpdir(), "alligator-new-app-"));
const project = join(tmp, "my-stack");
const name = (l: Lang) => `app-${l}`;
const folder = (l: Lang) => join(project, "apps", name(l));
// one target folder for all runs, shared with interop/new.ts: only the first build takes long
const target = join(root, "target", "new-service");
const env = { ...process.env, ALLIGATOR_HOME: join(tmp, "home"), ALLIGATOR_PASSPHRASE: "only-for-this-check", ALLIGATOR_LANG: "en", CARGO_TARGET_DIR: target };
// what the apps take the data folder of the user from
const user = join(tmp, "user");
const appEnv = { ...env, LOCALAPPDATA: user, XDG_DATA_HOME: user, HOME: user };
const dataDir = (l: Lang) => join(process.platform === "darwin" ? join(user, "Library", "Application Support") : user, name(l));

const running = new Set<ChildProcess>();
process.on("exit", () => {
	for (const c of running) c.kill();
	rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** npm is a .cmd on Windows, which only cmd starts. */
const program = (cmd: string, args: readonly string[]): [string, string[]] => (cmd === "npm" && process.platform === "win32" ? ["cmd", ["/c", cmd, ...args]] : [cmd, [...args]]);

/** Runs a program to its end; its output only if it fails. */
function sh(cwd: string, cmd: string, ...args: string[]): Promise<string> {
	return new Promise((done, fail) => {
		const c = spawn(...program(cmd, args), { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let all = "";
		c.stdout.on("data", (b) => ((out += b), (all += b)));
		c.stderr.on("data", (b) => (all += b));
		c.on("error", fail);
		c.on("close", (code) => (code === 0 ? done(out) : fail(new Error(`${cmd} ${args.join(" ")} (exit ${code}):\n${all}`))));
	});
}

const alligator = (...args: string[]) => sh(project, alligatorBin, ...args);

function equal(what: string, got: unknown, want: unknown): void {
	if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

type Program = { child: ChildProcess; lines: string[]; ended: Promise<number | null>; wait: (text: string) => Promise<string> };

/** Starts a program that keeps running; `input` goes to its standard input. */
function start(cmd: string, args: string[], cwd: string, e: NodeJS.ProcessEnv, input = ""): Program {
	const child = spawn(cmd, args, { cwd, env: e, stdio: ["pipe", "pipe", "pipe"] });
	running.add(child);
	child.stdin!.end(input);
	const lines: string[] = [];
	for (const s of [child.stdout!, child.stderr!]) createInterface({ input: s }).on("line", (l) => lines.push(l));
	let over = false;
	const ended = new Promise<number | null>((done) => child.on("close", (code) => ((over = true), running.delete(child), done(code))));
	/** Waits for the first line with `text`. */
	const wait = async (text: string) => {
		for (let i = 0; i < 1200; i++) {
			const line = lines.find((l) => l.includes(text));
			if (line !== undefined) return line;
			if (over) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		throw new Error(`no line with "${text}" in\n${lines.join("\n")}`);
	};
	return { child, lines, ended, wait };
}

/** SIGTERM; on Windows it just ends the program. */
async function stop(what: string, p: Program): Promise<void> {
	p.child.kill("SIGTERM");
	const code = await p.ended;
	if (process.platform !== "win32") equal(`${what}: exit code after SIGTERM`, code, 0);
}

/** Formats, checks, tests and builds an app with the tools of its language. */
async function build(l: Lang): Promise<void> {
	const dir = folder(l);
	if (l === "ts") {
		await sh(dir, "npm", "install", "--no-audit", "--no-fund");
		await Promise.all([sh(dir, "npm", "run", "check"), sh(dir, "npm", "test")]);
	} else if (l === "go") {
		await sh(dir, "go", "mod", "tidy");
		equal("gofmt", await sh(dir, "gofmt", "-l", "."), "");
		await Promise.all([sh(dir, "go", "vet", "."), sh(dir, "go", "test", "."), sh(dir, "go", "build", "-o", `app${exe}`, ".")]);
	} else {
		await sh(dir, "cargo", "test", "--quiet");
		await sh(dir, "cargo", "build", "--quiet");
	}
}

function startApp(l: Lang, args: string[], input = ""): Program {
	const [cmd, first]: [string, string[]] = l === "ts" ? [process.execPath, ["main.ts"]] : [l === "go" ? join(folder(l), `app${exe}`) : join(target, "debug", `${name(l)}${exe}`), []];
	return start(cmd, [...first, ...args], folder(l), appEnv, input);
}

const peerOf = async (p: Program) => /^App (\S+) is running/.exec(await p.wait("is running"))![1]!;

/** Joins the service of `alligator dev` and starts again without the invitation. */
async function checkJoin(l: Lang): Promise<void> {
	const none = startApp(l, []);
	equal(`${l}: exit code without an invitation`, await none.ended, 1);
	equal(`${l}: joined without an invitation`, existsSync(join(dataDir(l), "node.json")), false);

	const node = "networks/dev/greeter";
	const invitation = (await alligator("invite", "create", "--node", node, "--group", "users", "--net")).split("\n")[0]!.trim();
	const first = startApp(l, [invitation]);
	const peer = await peerOf(first);
	await first.wait("Joining …");
	equal(`${l}: answer`, /Hello, Anna!/.test(await first.wait("The service answers:")), true);
	await stop(l, first);

	const again = startApp(l, []);
	equal(`${l}: peer ID after a restart`, await peerOf(again), peer);
	equal(`${l}: answer after a restart`, /Hello, Anna!/.test(await again.wait("The service answers:")), true);
	equal(`${l}: joined again`, again.lines.some((x) => x.startsWith("Join")), false);
	equal(`${l}: key in the data folder`, existsSync(join(dataDir(l), "node.seed")), true);
	await stop(l, again);

	// somebody else with the same invitation
	const other = startApp(l, ["--data", join(tmp, `other-${l}`), invitation]);
	await other.wait("the invitation was refused");
	equal(`${l}: exit code with a used invitation`, await other.ended, 1);
}

const nowS = () => Math.floor(Date.now() / 1000);

type Caller = { node: RunningNode; invite: () => string; /** peer IDs of the confirmed apps */ asked: string[] };

/** A service in this process that confirms the apps and calls them back. */
async function startCaller(): Promise<Caller> {
	const dir = join(tmp, "caller");
	mkdirSync(dir);
	const invite = { groups: ["users"], confirm: false };
	writeFileSync(join(dir, "access.datalog"), 'group_prefix("users", "greeter.");\n');
	writeFileSync(join(dir, "node.json"), JSON.stringify({ v: 1, seed: "node.seed", appKey: "caller", listen: ["/ip4/127.0.0.1/tcp/0"], access: "access.datalog", mdns: false, invite, limits }));
	const asked: string[] = [];
	const node = await runNode(join(dir, "node.json"), {
		methods: [{ name: "greeter.hello", id: 8, handler: (c) => `Hi, ${c.args[0]}!` }],
		onInvite: (p) => asked.push(peerIdText(p.peer)) > 0,
	});
	const address = parseMultiaddr(`/ip4/127.0.0.1/tcp/${node.addresses[0]!.split(":")[1]}`);
	return { node, asked, invite: () => createInvite(dir, invite, node.peerId, "caller", [address], { groups: ["users"], net: true, mutual: true, confirm: true }, nowS()).text };
}

/** The other direction, with a second installation that asks for its invitation. */
async function checkCallback(l: Lang, caller: Caller): Promise<void> {
	const data = join(tmp, `second-${l}`);
	const show = async (p: Program) => {
		const peer = parsePeerIdText(await peerOf(p));
		await p.wait("The service answers:"); // the app is connected
		return nodeCall(caller.node, peer, `${name(l)}.show`, ["Time for a break"]).catch((e) => (isCallError(e) ? e.callCode : String(e)));
	};
	const first = startApp(l, ["--data", data], `${caller.invite()}\n`);
	equal(`${l}: the service calls the app without a right`, await show(first), 403);
	equal(`${l}: the service was asked about this app`, caller.asked.includes(await peerOf(first)), true);
	await stop(l, first);
	const file = join(data, "access.datalog");
	const access = readFileSync(file, "utf8");
	writeFileSync(file, access.replace("// group_prefix(", "group_prefix("));
	const second = startApp(l, ["--data", data]);
	equal(`${l}: the service calls the app with a right`, await show(second), true);
	await second.wait('Message: "Time for a break"');
	await stop(l, second);
}

/** Service and apps with one command; the line of an app has its name in front. */
async function checkDev(): Promise<void> {
	const all = start(alligatorBin, ["dev"], project, env);
	const of = (l: Lang, text: string) => all.lines.filter((x) => x.startsWith(name(l)) && x.includes(text));
	/** Waits for the line with `text` that an app shows for the `n`th time. */
	const nth = async (l: Lang, text: string, n: number) => {
		for (let i = 0; i < 1200 && of(l, text).length < n && all.child.exitCode === null; i++) await new Promise((r) => setTimeout(r, 50));
		const line = of(l, text)[n - 1];
		if (line === undefined) throw new Error(`dev: ${name(l)}: no line ${n} with "${text}" in\n${all.lines.join("\n")}`);
		return line;
	};
	await Promise.all(
		langs.map(async (l) => {
			equal(`dev: ${l}: answer`, /Hello, Anna!/.test(await nth(l, "The service answers:", 1)), true);
			const main = join(folder(l), l === "ts" ? "main.ts" : l === "go" ? "main.go" : "src/main.rs");
			writeFileSync(main, `${readFileSync(main, "utf8")}// changed\n`);
			equal(`dev: ${l}: answer after a change`, /Hello, Anna!/.test(await nth(l, "The service answers:", 2)), true);
			const peers = of(l, "is running").map((x) => /App (\S+) is running/.exec(x)![1]);
			equal(`dev: ${l}: peer ID after a change`, peers[1], peers[0]);
			equal(`dev: ${l}: joined once`, of(l, "Joining").length, 1);
			equal(`dev: ${l}: data`, existsSync(join(project, "networks", "dev", ".apps", name(l), "node.seed")), true);
		}),
	);
	equal("dev: an invitation in its output", all.lines.some((x) => x.includes("ali1")), false);
	await stop("dev with apps", all);
}

// all apps come from one address here
const limits = { keyFetchesPerIp: 1000, handshakeRate: 1000, datalogTimeMs: 1000 };

const builds = [["cargo", ["build", "--quiet", "-p", "alligator-is-cli"], root], ["npm", ["run", "build", "--silent"], join(root, "js")]] as const;
for (const [cmd, args, cwd] of builds) {
	const r = spawnSync(...program(cmd, args), { cwd, stdio: "inherit" });
	if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
}
await sh(tmp, alligatorBin, "new", "project", "my-stack");
await alligator("new", "service", "greeter", "--lang", "ts", "--lib", root);
for (const l of langs) await alligator("new", "app", name(l), "--lang", l, "--lib", root);
// a free port instead of 4100: other nodes may run on this computer
const nodeJson = join(project, "networks", "dev", "greeter", "node.json");
const settings = JSON.parse(readFileSync(nodeJson, "utf8"));
writeFileSync(nodeJson, JSON.stringify({ ...settings, listen: ["/ip4/127.0.0.1/tcp/0"], limits }));

const dev = start(alligatorBin, ["dev", "greeter"], project, env);
const caller = await startCaller();
const results = await Promise.allSettled(
	langs.map(async (l) => {
		const t0 = Date.now();
		await Promise.all([build(l), dev.wait("Listening on 127.0.0.1:")]);
		const built = Date.now();
		await checkJoin(l);
		await checkCallback(l, caller);
		return `${l.padEnd(4)}  ok   built and tested in ${((built - t0) / 1000).toFixed(0)} s, in all ${((Date.now() - t0) / 1000).toFixed(0)} s`;
	}),
);
let failed = false;
for (const [i, r] of results.entries()) {
	if (r.status === "rejected") failed = true;
	console.log(r.status === "fulfilled" ? r.value : `${langs[i]}  FAILED  ${(r.reason as Error).message}`);
}
if (failed) console.log(`dev:\n${dev.lines.join("\n")}`);
await caller.node.close();
await stop("dev", dev);
if (!failed) {
	await checkDev();
	console.log("dev   ok   the service and all apps with one command");
}
// what Git would take: no key, and nothing of an installation in the folder of an app
await sh(project, "git", "init", "--quiet");
await sh(project, "git", "add", "--all");
const files = (await sh(project, "git", "ls-files")).split("\n");
const secret = files.filter((f) => /\.(seed|root)$|\/(held|tokens|invites|audit|revocations)\/|^apps\/.*(node\.json|access\.datalog)$/.test(f));
equal("keys or data of a node in Git", secret.join(" "), "");
console.log(`git   ok   ${files.length - 1} files, no key`);
process.exit(failed ? 1 : 0);
