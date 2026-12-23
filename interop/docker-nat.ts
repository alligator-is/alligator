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
 * Builds at the same time the drivers for Linux (docker-drivers.ts) and the image
 * `alligator-nat` (node:24-alpine with iproute2, iptables, iptables-legacy, ip6tables,
 * miniupnpd), then runs interop/nat-net.ts (or nat-invite.ts) in a privileged container (only for
 * namespaces and iptables; nothing leaves the container) and removes it.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { buildDrivers, root, sh } from "./docker-drivers.ts";

const IMAGE = "alligator-nat";

const stage = mkdtempSync(join(tmpdir(), "alligator-nat-"));
const debug = process.argv.includes("--debug");
const invite = process.argv[2] === "invite";
const release = process.argv.includes("release");
const name = `alligator-${invite ? "invite" : "nat"}-${debug ? "debug" : process.pid}`;
try {
	console.log("Treiber für Linux (Go, Rust in rust:1-alpine) und Image …");
	await Promise.all([
		buildDrivers(stage, ["nattest", "invitetest"], release),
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
