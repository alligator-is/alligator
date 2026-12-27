/**
 * `alligator new` as a user gets it (PLANUNG PN1): one project with a service each in Rust,
 * TypeScript and Go, created with the library of this repository (`--lib`). Every service is
 * formatted, built and passes its own tests; then all three run in the network `dev`, create
 * their key at the first start, answer a local call and a call over TCP from an invited node,
 * and stop cleanly with SIGTERM (not on Windows, which has no SIGTERM). The second start is
 * `alligator run <service>`, the same for all three: it builds, shows the output unchanged and
 * ends with the exit code of the program. Git would take no key.
 * At the end `alligator dev` runs all of them together: code that does not build leaves the old
 * version running, the repaired one replaces it, and the file of `alligator types` for a caller is
 * written again (PN21). Then the services call each other, each in another
 * language, after `alligator allow` and neither without it nor after `alligator deny`
 * (`new-allow.ts`). Each network has a random `appKey` of its own in `app.key`, which Git does not
 * take: in a clone `alligator new network dev` makes a network of its own, for `prod` the command says
 * where the key comes from (PLANUNG AK, SA4).
 *
 *   node interop/new.ts [--only rust,ts,go] [--packed]
 *
 * With `--packed` the services take the packed libraries instead, as after a release (`new-packed.ts`).
 *
 * Needs `npm ci` in js/, and the npm registry or npm's cache. Listens on 127.0.0.1 only.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { checkAllow } from "./new-allow.ts";
import { pack } from "./new-packed.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const alligatorBin = join(root, `target/debug/alligator${exe}`);
type Lang = "rust" | "ts" | "go";
const option = process.argv.indexOf("--only");
const only = option > 0 ? process.argv[option + 1]!.split(",") : ["rust", "ts", "go"];
const langs = (["rust", "ts", "go"] as Lang[]).filter((l) => only.includes(l));

const tmp = mkdtempSync(join(tmpdir(), "alligator-new-"));
const project = join(tmp, "my-stack");
const service = (l: Lang) => join(project, "services", `svc-${l}`);
const settings = (l: Lang) => join(project, "networks", "dev", `svc-${l}`);
// one target folder for all runs: only the first build takes long
const target = join(root, "target", "new-service");
const env: NodeJS.ProcessEnv = { ...process.env, ALLIGATOR_HOME: join(tmp, "home"), ALLIGATOR_PASSPHRASE: "only-for-this-check", ALLIGATOR_LANG: "en", CARGO_TARGET_DIR: target };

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

/** Formats, checks, tests and builds a service with the tools of its language. */
async function build(l: Lang): Promise<void> {
	const dir = service(l);
	if (l === "ts") {
		await sh(dir, "npm", "install", "--no-audit", "--no-fund");
		await sh(dir, "npm", "run", "check");
		await sh(dir, "npm", "test");
	} else if (l === "go") {
		await sh(dir, "go", "mod", "tidy");
		const bad = await sh(dir, "gofmt", "-l", ".");
		if (bad) throw new Error(`gofmt: ${bad}`);
		await sh(dir, "go", "vet", ".");
		await sh(dir, "go", "test", ".");
		await sh(dir, "go", "build", "-o", `service${exe}`, ".");
	} else {
		await sh(dir, "cargo", "test", "--quiet");
		await sh(dir, "cargo", "build", "--quiet");
	}
}

type Started = { child: ChildProcess; peer: string; addr: string; quic: string; newKey: boolean };

/** The program of a service, started with its node.json. */
function own(l: Lang): Promise<Started> {
	const node = join(settings(l), "node.json");
	const [cmd, args]: [string, string[]] = l === "ts" ? [process.execPath, ["main.ts", node]] : [l === "go" ? join(service(l), `service${exe}`) : join(target, "debug", `svc-rust${exe}`), [node]];
	return started(l, spawn(cmd, args, { cwd: service(l), env, stdio: ["ignore", "pipe", "inherit"] }), 20);
}

/** `alligator run`; what the build tools say is on stderr and only shown if it fails. */
const run = (l: Lang) => spawn(alligatorBin, ["run", `svc-${l}`, "--network", "dev"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });

/** Waits for the line with the address of a service. */
function started(l: Lang, child: ChildProcess, seconds: number): Promise<Started> {
	running.add(child);
	child.on("exit", () => running.delete(child));
	return new Promise((done, fail) => {
		const s: Started = { child, peer: "", addr: "", quic: "", newKey: false };
		const timer = setTimeout(() => fail(new Error(`${l}: no start line after ${seconds} s`)), seconds * 1000);
		let said = "";
		child.stderr?.on("data", (b) => (said = (said + b).slice(-4000)));
		child.on("close", (code) => fail(new Error(`${l}: ended with ${code}\n${said}`)));
		createInterface({ input: child.stdout! }).on("line", (line) => {
			if (line.startsWith("New key created")) s.newKey = true;
			s.peer = /^Node (\S+) is running/.exec(line)?.[1] ?? s.peer;
			const [, at, quic] = /^Listening on (\S+)( \(QUIC\))?/.exec(line) ?? [];
			if (at) s[quic ? "quic" : "addr"] = at;
			// Node.js has no QUIC (PLANUNG QU4n)
			if (!s.peer || !s.addr || (l !== "ts" && !s.quic)) return;
			clearTimeout(timer);
			done(s);
		});
	});
}

/** SIGTERM as Docker, systemd and Kubernetes send it; on Windows it just ends the program. */
function stop(s: Started): Promise<number | null> {
	return new Promise((done) => {
		s.child.removeAllListeners("exit");
		s.child.on("exit", (code) => (running.delete(s.child), done(code)));
		s.child.kill("SIGTERM");
	});
}

function equal(what: string, got: unknown, want: unknown): void {
	if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
}

async function check(l: Lang): Promise<string> {
	const name = `svc-${l}`;
	const t0 = Date.now();
	await build(l);
	const built = Date.now() - t0;
	// a free port instead of 4100…: other nodes may run on this computer
	const file = join(settings(l), "node.json");
	writeFileSync(file, readFileSync(file, "utf8").replace(/\/(tcp|udp)\/\d+/g, "/$1/0"));
	const first = await own(l);
	equal(`${l}: new key at the first start`, first.newKey, true);
	const node = `networks/dev/${name}`;
	equal(`${l}: local call`, (await alligator("node", "call", `${name}.hello`, "Anna", "--node", node)).trim(), '"Hello, Anna!"');
	equal(`${l}: stream`, (await alligator("node", "call", `${name}.count`, "3", "--node", node)).replace(/\s+/g, " ").trim(), '1 2 3 "3 counted"');
	// over TCP: refused without a right, allowed for an invited node
	const invite = (await alligator("invite", "create", "--node", node, "--group", "users", "--net")).split("\n")[0]!.trim();
	await sh(project, alligatorBin, "node", "init", "--dir", join(tmp, `caller-${l}`), "--invite", invite);
	const remote = ["--peer", first.peer, "--addr", first.addr, "--as", join(tmp, `caller-${l}`, "node.json")];
	equal(`${l}: call over TCP`, (await alligator("node", "call", `${name}.hello`, "Ben", ...remote)).trim(), '"Hello, Ben!"');
	const [ip, port] = (first.quic || first.addr).split(":");
	const fast = first.quic ? `/ip4/${ip}/udp/${port}/quic-v1` : first.addr;
	const played = await alligator("node", "call", `${name}.play`, "5", "--peer", first.peer, "--addr", fast, "--as", join(tmp, `caller-${l}`, "node.json"));
	// a position may be missing, the points never are
	equal(`${l}: points of the fast method${first.quic ? " over QUIC" : ""}`, played.trim().split("\n").at(-1), "50");
	const refused = await alligator("node", "call", "admin.status", ...remote).then(
		() => "allowed",
		(e: Error) => (/403/.test(e.message) ? "403" : e.message),
	);
	equal(`${l}: other methods over TCP`, refused, "403");
	const code = await stop(first);
	if (process.platform !== "win32") equal(`${l}: exit code after SIGTERM`, code, 0);
	// a release build of the Rust service takes a while the first time
	const second = await started(l, run(l), 600);
	equal(`${l}: new key at the second start`, second.newKey, false);
	equal(`${l}: peer ID after a restart`, second.peer, first.peer);
	equal(`${l}: call after alligator run`, (await alligator("node", "call", `${name}.hello`, "Eva", "--node", node)).trim(), '"Hello, Eva!"');
	const codeOfRun = await stop(second);
	if (process.platform !== "win32") equal(`${l}: exit code of alligator run after SIGTERM`, codeOfRun, 0);
	const good = readFileSync(file, "utf8");
	writeFileSync(file, good.replace('"closed"', '"no such mode"'));
	const failing = run(l);
	failing.stderr!.resume();
	const failed = await new Promise((done) => failing.on("exit", done));
	equal(`${l}: exit code of alligator run when the program fails`, failed, 1);
	writeFileSync(file, good);
	return `${l.padEnd(4)}  ok   built and tested in ${(built / 1000).toFixed(0)} s, in all ${((Date.now() - t0) / 1000).toFixed(0)} s`;
}

/** `alligator dev` with all services: started together, again after a change of the code. */
async function checkDev(): Promise<string> {
	const t0 = Date.now();
	const child = spawn(alligatorBin, ["dev"], { cwd: project, env, stdio: ["ignore", "pipe", "inherit"] });
	running.add(child);
	child.on("exit", () => running.delete(child));
	const lines: string[] = [];
	createInterface({ input: child.stdout! }).on("line", (l) => lines.push(l));
	/** Waits for a new line of this service that contains `text`. */
	let from = 0;
	const wait = async (l: Lang, text: string) => {
		for (let i = 0; i < 1200; i++) {
			if (lines.slice(from).some((x) => x.startsWith(`svc-${l}`) && x.includes(text))) return;
			await new Promise((r) => setTimeout(r, 50));
		}
		throw new Error(`dev, ${l}: no line with "${text}" in\n${lines.slice(from).join("\n")}`);
	};
	const hello = (l: Lang) => alligator("node", "call", `svc-${l}.hello`, "Anna", "--node", `networks/dev/svc-${l}`);
	await Promise.all(langs.map((l) => wait(l, "Listening on 127.0.0.1:")));
	for (const l of langs) equal(`dev, ${l}: call`, (await hello(l)).trim(), '"Hello, Anna!"');
	// TypeScript has no build that could fail
	const l = langs.find((x) => x !== "ts");
	if (l) {
		// types of its methods for a caller in this project: `dev` writes them again when they change
		const types = join(project, "web", "client.ts");
		await alligator("types", `networks/dev/svc-${l}`, "--lang", "ts", "--prefix", `svc-${l}.`, "--out", types);
		equal(`dev, ${l}: types`, readFileSync(types, "utf8").includes("/** greets */"), true);
		const file = join(service(l), l === "go" ? "methods.go" : "src/methods.rs");
		const good = readFileSync(file, "utf8");
		from = lines.length;
		writeFileSync(file, `${good}\nbroken\n`);
		await wait(l, "the previous version keeps running");
		equal(`dev, ${l}: call after a failed build`, (await hello(l)).trim(), '"Hello, Anna!"');
		from = lines.length;
		writeFileSync(file, good.replace("Hello, ", "Good day, ").replace('"greets"', '"says good day"'));
		await wait(l, "Listening on");
		await wait(l, `types written again: ${join("web", "client.ts")}`);
		equal(`dev, ${l}: types after a change`, readFileSync(types, "utf8").includes("/** says good day */"), true);
		equal(`dev, ${l}: call after a change`, (await hello(l)).trim(), '"Good day, Anna!"');
	}
	const code = await stop({ child, peer: "", addr: "", quic: "", newKey: false });
	if (process.platform !== "win32") equal("dev: exit code after SIGTERM", code, 0);
	return `dev   ok   ${langs.length} services together, in ${((Date.now() - t0) / 1000).toFixed(0)} s`;
}

/** The key in `app.key` of a network or a service. */
const appKey = (...path: string[]) => readFileSync(join(...path, "app.key"), "utf8").trim();

/** The random keys: one per network, the same for all its services. */
function checkKeys(): string[] {
	const nets = ["dev", "prod"].map((n) => join(project, "networks", n));
	const keys = nets.map((n) => appKey(n));
	for (const [i, n] of nets.entries()) {
		equal("form of a random appKey", /^[a-z2-7]{26}$/.test(keys[i]!), true);
		for (const l of langs) equal(`${l}: the appKey of its network`, appKey(n, `svc-${l}`) === keys[i], true);
	}
	equal("two networks with the same appKey", keys[0] === keys[1], false);
	return keys;
}

/**
 * The project on the computer of another developer, from Git: the network `dev` is not in it, and
 * `app.key` of the others is missing. `alligator new network dev` makes one of their own, with the
 * permissions of `project.json` (PLANUNG SA4).
 */
async function checkClone(keys: string[]): Promise<string> {
	const t0 = Date.now();
	const author = ["-c", "user.name=check", "-c", "user.email=check@example.org"];
	await sh(project, "git", ...author, "commit", "--quiet", "-m", "check");
	const clone = join(tmp, "clone");
	await sh(tmp, "git", "clone", "--quiet", project, clone);
	const l = (["go", "ts", "rust"] as Lang[]).find((x) => langs.includes(x))!;
	const nets = join(clone, "networks");
	equal("dev in a clone", existsSync(join(nets, "dev")), false);
	env.ALLIGATOR_HOME = join(tmp, "home-clone");
	const refused = await sh(clone, alligatorBin, "run", `svc-${l}`, "--network", "prod").then(
		() => "started",
		(e: Error) => (/app\.key is missing.*backup/.test(e.message) ? "app.key is missing" : e.message),
	);
	equal("prod in a clone", refused, "app.key is missing");
	equal("prod in a clone: no new app.key", existsSync(join(nets, "prod", "app.key")), false);
	const none = await sh(clone, alligatorBin, "dev").then(() => "started", (e: Error) => e.message);
	equal("dev in a clone: what to do", none.includes("alligator new network dev"), true);
	const made = await sh(clone, alligatorBin, "new", "network", "dev");
	const allow: Record<string, string[]> = JSON.parse(readFileSync(join(clone, "project.json"), "utf8")).allow ?? {};
	for (const [caller, services] of Object.entries(allow)) for (const s of services) equal(`dev in a clone: ${caller} → ${s}`, made.includes(`  ${caller} → ${s}\n`), true);
	const child = spawn(alligatorBin, ["dev", `svc-${l}`], { cwd: clone, env, stdio: ["ignore", "pipe", "inherit"] });
	running.add(child);
	child.on("exit", () => running.delete(child));
	await new Promise<void>((done, fail) => {
		const timer = setTimeout(() => fail(new Error("dev in a clone: not started after 300 s")), 300_000);
		createInterface({ input: child.stdout! }).on("line", (x) => {
			if (x.includes("Listening on 127.0.0.1:")) (clearTimeout(timer), done());
		});
	});
	const call = await sh(clone, alligatorBin, "node", "call", `svc-${l}.hello`, "Anna", "--node", `networks/dev/svc-${l}`);
	equal("dev in a clone: call", /, Anna!"$/.test(call.trim()), true);
	await stop({ child, peer: "", addr: "", quic: "", newKey: false });
	equal("dev in a clone: a new appKey", keys.includes(appKey(nets, "dev")), false);
	equal("dev in a clone: the service has it too", appKey(nets, "dev", `svc-${l}`) === appKey(nets, "dev"), true);
	return `clone ok   a dev of its own, prod asks for its appKey, in ${((Date.now() - t0) / 1000).toFixed(0)} s`;
}

for (const [cmd, args, cwd] of [["cargo", ["build", "--quiet", "-p", "alligator-is-cli"], root], ["npm", ["run", "build", "--silent"], join(root, "js")]] as const) {
	const r = spawnSync(...program(cmd, args), { cwd, stdio: "inherit" });
	if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
}
await sh(tmp, alligatorBin, "new", "project", "my-stack");
const packed = process.argv.includes("--packed") ? pack(root, join(tmp, "packed"), langs) : undefined;
Object.assign(env, packed?.env);
for (const l of langs) {
	await alligator("new", "service", `svc-${l}`, "--lang", l, ...(packed ? [] : ["--lib", root]));
	packed?.use(l, project, service(l));
}
await alligator("new", "network", "prod");
const keys = checkKeys();
const results = await Promise.allSettled(langs.map(check));
let failed = false;
for (const [i, r] of results.entries()) {
	if (r.status === "rejected") failed = true;
	console.log(r.status === "fulfilled" ? r.value : `${langs[i]}  FAILED  ${(r.reason as Error).message}`);
}
if (!failed) console.log(await checkDev());
if (!failed && langs.length > 1) {
	const services = langs.map((l) => ({ name: `svc-${l}`, lang: l, dir: service(l), settings: settings(l) }));
	const dev = () => {
		const child = spawn(alligatorBin, ["dev"], { cwd: project, env, stdio: ["ignore", "pipe", "inherit"] });
		running.add(child);
		child.on("exit", () => running.delete(child));
		return child;
	};
	console.log(await checkAllow(services, alligator, dev));
}
// what Git would take
await sh(project, "git", "init", "--quiet");
await sh(project, "git", "add", "--all");
const files = (await sh(project, "git", "ls-files")).split("\n");
const secret = files.filter((f) => /\.(seed|root|key)$|\/(held|tokens|invites|audit|revocations)\//.test(f));
equal("keys or data of a node in Git", secret.join(" "), "");
const shown = files.filter((f) => f && keys.some((k) => readFileSync(join(project, f), "utf8").includes(k)));
equal("files in Git with an appKey in them", shown.join(" "), "");
console.log(`git   ok   ${files.length - 1} files, no key`);
if (!failed) console.log(await checkClone(keys));
process.exit(failed ? 1 : 0);
