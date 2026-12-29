/**
 * NAT test environment in Docker Desktop (PLANUNG 67 step 4b.6, D1; step 4f.8): real NATs with
 * iptables in network namespaces of one container.
 *
 *   node interop/docker-nat.ts [only <text>] [jobs <n>]    all scenarios, about 5 minutes
 *   node interop/docker-nat.ts idle [<minutes>]            bytes while idle, 10 minutes
 *   node interop/docker-nat.ts invite [only <text>] [jobs <n>] [runs <n>] [release]
 *                                                          invitations (step 4c.9)
 *   node interop/docker-nat.ts punch [only <text>] [jobs <n>] [runs <n>]
 *                                                          hole punching: TCP against QUIC (QU4.6), about 4 minutes
 *   node interop/docker-nat.ts dht [only <text>]           the own DHT (step 4d.6), about 6 minutes
 *   node interop/docker-nat.ts dht measure [<text>] | idle [<minutes>]
 *                                                          its bytes and limits
 *   node interop/docker-nat.ts mainline [only <text>]      the Mainline DHT (step 4d.8), about 2 minutes
 *   node interop/docker-nat.ts [invite|punch|dht|mainline] --debug
 *
 * With --debug the container `alligator-nat-debug` (or `alligator-invite-debug`,
 * `alligator-dht-debug`, `alligator-mainline-debug`) keeps running for single steps (docker exec); remove it with
 * `docker rm -f <name>`.
 * With `release` the Rust drivers are built with optimization: for measuring times.
 *
 * Builds at the same time the drivers for Linux (docker-drivers.ts) and the image
 * `alligator-nat` (node:26-alpine with iproute2, iptables, iptables-legacy, ip6tables,
 * miniupnpd), then runs interop/nat-net.ts (or nat-invite.ts, nat-punch.ts, dht-net.ts, dht-mainline.ts) in a
 * privileged container (only for namespaces and iptables; nothing leaves the container) and removes
 * it. Those of the own DHT and of Mainline have no network at all.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDrivers, buildMainlinePeer, copyLibrary, root, sh } from "./docker-drivers.ts";

const IMAGE = "alligator-nat";

const stage = mkdtempSync(join(tmpdir(), "alligator-nat-"));
const debug = process.argv.includes("--debug");
/** The script in the container, and the drivers it needs. */
const MODES = {
	nat: { script: "nat-net.ts", drivers: ["nattest"] },
	invite: { script: "nat-invite.ts", drivers: ["nattest", "invitetest"] },
	punch: { script: "nat-punch.ts", drivers: ["nattest"] },
	dht: { script: "dht-net.ts", drivers: ["nattest", "dhttest"] },
	mainline: { script: "dht-mainline.ts", drivers: ["nattest", "invitetest", "dhttest"] },
};
const mode = (["invite", "punch", "dht", "mainline"] as const).find((m) => m === process.argv[2]) ?? "nat";
const release = process.argv.includes("release");
const name = `alligator-${mode}-${debug ? "debug" : process.pid}`;
try {
	console.log("Treiber für Linux (Go, Rust in rust:1-alpine) und Image …");
	await Promise.all([
		buildDrivers(stage, MODES[mode].drivers, release ? "dynamic" : "debug"),
		sh("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM node:26-alpine\nRUN apk add --no-cache iproute2 iptables iptables-legacy ip6tables miniupnpd\n" }),
	]);
	if (mode === "mainline") await buildMainlinePeer(stage);
	copyLibrary(stage);
	// next to js/ as in the repository: nat-invite.ts imports the library
	mkdirSync(join(stage, "interop"));
	const scripts = readdirSync(join(root, "interop")).filter((f) => /^(nat|dht)-.*\.ts$/.test(f));
	for (const f of [...scripts, "package.json"]) cpSync(join(root, "interop", f), join(stage, "interop", f));

	// copied into the container, not mounted: the drivers start faster from its own file system
	if (debug) spawnSync("docker", ["rm", "-f", name]);
	const run = debug ? ["sleep", "7200"] : ["node", `/work/interop/${MODES[mode].script}`, "/work", ...process.argv.slice(mode === "nat" ? 2 : 3)];
	// --rm: gone with its script, which ends by itself, even if this one here is stopped before
	const alone = mode === "dht" || mode === "mainline" ? ["--network", "none", "--rm"] : [];
	await sh("docker", ["create", "--name", name, "--privileged", ...alone, IMAGE, ...run]);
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
