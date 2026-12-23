/**
 * NAT test environment in Docker Desktop (PLANUNG 67 step 4b.6, D1; step 4f.8): real NATs with
 * iptables in network namespaces of one container.
 *
 *   node interop/docker-nat.ts [only <text>] [jobs <n>]    all scenarios, about 2 minutes
 *   node interop/docker-nat.ts idle [<minutes>]            bytes while idle, 10 minutes
 *   node interop/docker-nat.ts invite [only <text>] [jobs <n>] [runs <n>] [release]
 *                                                          invitations (step 4c.9)
 *   node interop/docker-nat.ts [invite] --debug
 *
 * With --debug the container `alligator-nat-debug` (or `alligator-invite-debug`) keeps running
 * for single steps (docker exec); remove it with `docker rm -f <name>`.
 * With `release` the Rust drivers are built with optimization: for measuring times.
 *
 * Builds at the same time the Go drivers for Linux, the Rust drivers in `rust:1-alpine` (musl,
 * static; crates from the local Cargo cache, offline) and the image `alligator-nat`
 * (node:24-alpine with iproute2, iptables, iptables-legacy, ip6tables, miniupnpd), then runs
 * interop/nat-net.ts (or nat-invite.ts) in a privileged container (only for namespaces and
 * iptables; nothing leaves the container) and removes it.
 */
import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const IMAGE = "alligator-nat";

function sh(cmd: string, args: string[], opts: SpawnOptions & { input?: string } = {}): Promise<void> {
	return new Promise((resolve, reject) => {
		const p = spawn(cmd, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		p.stdout!.on("data", (d) => (out += d));
		p.stderr!.on("data", (d) => (out += d));
		p.stdin!.end(opts.input ?? "");
		p.once("error", reject);
		p.once("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")}: ${out}`))));
	});
}

/**
 * The Rust drivers. The target volume is shared by all checkouts, always mounted as /src: Cargo
 * compares only the times of the files there and could take the build of another checkout for
 * fresh. So the drivers are kept by the hash of their sources, new ones are built anew, and only
 * one checkout builds at a time.
 */
const DRIVERS = ["nattest", "invitetest"];
const release = process.argv.includes("release");
const kind = release ? "release" : "debug";
const rustScript = `mkdir -p /usr/local/cargo/registry /target/drivers
exec 9>/target/drivers.lock
flock 9
cp -r /host-cargo/cache /host-cargo/index /usr/local/cargo/registry/
cd /src
h=$( (cat Cargo.toml Cargo.lock; find rust -path rust/tests -prune -o -type f \\( -name '*.rs' -o -name '*.toml' \\) -print | sort | xargs cat) | sha256sum | cut -c1-32)-${kind}
if [ ! -d /target/drivers/$h ]; then
  rm -rf /target/${kind}/.fingerprint/alligator-is-* /target/drivers/new
  mkdir /target/drivers/new
  cargo build --quiet --offline --locked -p alligator-is ${DRIVERS.map((d) => `--bin ${d}`).join(" ")} --target-dir /target${release ? " --release" : ""}
  for d in ${DRIVERS.join(" ")}; do strip -o /target/drivers/new/$d /target/${kind}/$d; done
  mv /target/drivers/new /target/drivers/$h
  ls -t /target/drivers | tail -n +6 | while read f; do rm -r /target/drivers/$f; done
fi
for d in ${DRIVERS.join(" ")}; do cp /target/drivers/$h/$d /out/$d-rust; done`;

const stage = mkdtempSync(join(tmpdir(), "alligator-nat-"));
const debug = process.argv.includes("--debug");
const invite = process.argv[2] === "invite";
const name = `alligator-${invite ? "invite" : "nat"}-${debug ? "debug" : process.pid}`;
try {
	console.log("Treiber für Linux (Go, Rust in rust:1-alpine) und Image …");
	await Promise.all([
		...DRIVERS.map((d) => sh("go", ["build", "-o", join(stage, `${d}-go`), `./cmd/${d}`], { cwd: root + "go", env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" } })),
		sh("docker", ["run", "--rm", "-e", "CARGO_BUILD_JOBS=2", "-v", `${root.replace(/[\\/]$/, "")}:/src:ro`, "-v", `${join(homedir(), ".cargo", "registry")}:/host-cargo:ro`, "-v", "alligator-rust-target:/target", "-v", `${stage}:/out`, "rust:1-alpine", "sh", "-ec", rustScript]),
		sh("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM node:24-alpine\nRUN apk add --no-cache iproute2 iptables iptables-legacy ip6tables miniupnpd\n" }),
	]);
	mkdirSync(join(stage, "js"));
	// dereference: in a worktree js/node_modules may be a link to the main checkout; without the
	// packages only needed for checking
	const unused = ["typescript", "@typescript", "@types"].map((p) => join(root, "js", "node_modules", p) + sep);
	for (const p of ["src", "node_modules", "package.json"])
		cpSync(join(root, "js", p), join(stage, "js", p), { recursive: true, dereference: true, filter: (f) => !unused.some((u) => (f + sep).startsWith(u)) });
	// next to js/ as in the repository: nat-invite.ts imports the library
	mkdirSync(join(stage, "interop"));
	for (const f of ["nat-net.ts", "nat-world.ts", "nat-find.ts", "nat-invite.ts", "package.json"]) cpSync(join(root, "interop", f), join(stage, "interop", f));
	for (const d of DRIVERS) for (const l of ["go", "rust"]) chmodSync(join(stage, `${d}-${l}`), 0o755);

	// copied into the container, not mounted: the drivers start faster from its own file system
	if (debug) spawnSync("docker", ["rm", "-f", name]);
	const run = debug ? ["sleep", "7200"] : ["node", `/work/interop/${invite ? "nat-invite" : "nat-net"}.ts`, "/work", ...process.argv.slice(invite ? 3 : 2)];
	await sh("docker", ["create", "--name", name, "--privileged", IMAGE, ...run]);
	await sh("docker", ["cp", `${stage}/.`, `${name}:/work`]);
	if (debug) {
		await sh("docker", ["start", name]);
		console.log(`Container ${name} läuft, Dateien in /work`);
	} else {
		console.log("Szenarien …");
		process.exitCode = await new Promise<number>((r) => spawn("docker", ["start", "-a", name], { stdio: ["ignore", "inherit", "inherit"] }).once("close", (c) => r(c ?? 1)));
	}
} finally {
	if (!debug) spawnSync("docker", ["rm", "-f", name]);
	rmSync(stage, { recursive: true, force: true });
}
