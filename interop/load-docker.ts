/**
 * interop/load.ts and interop/load-nodes.ts under Linux, in a container without a network: most
 * services run there, and only there the bytes of idle nodes can be counted.
 *
 *   node interop/load-docker.ts load  [<arguments of load.ts>]
 *   node interop/load-docker.ts nodes [<arguments of load-nodes.ts>]     e.g. nodes --idle 10
 *
 * Builds the programs for Linux first (docker-drivers.ts), Rust with optimization, and lets Rust use
 * mimalloc as the Dockerfile of `alligator new` does; `--allocator musl` leaves the one of Alpine.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDrivers, copyLibrary, root, sh } from "./docker-drivers.ts";

const SCRIPTS: Record<string, string> = { load: "load.ts", nodes: "load-nodes.ts" };
const [what = "", ...args] = process.argv.slice(2);
const script = SCRIPTS[what];
if (!script) {
	console.error("usage: node interop/load-docker.ts load|nodes [<arguments>]");
	process.exit(2);
}

const IMAGE = "alligator-load";
const own = args.indexOf("--allocator");
const preload = own >= 0 && args.splice(own, 2)[1] === "musl" ? "" : "/usr/lib/libmimalloc.so";
const stage = mkdtempSync(join(tmpdir(), "alg-load-docker-"));
const name = `alligator-load-${process.pid}`;
try {
	await Promise.all([
		buildDrivers(stage, ["loadtest"], true),
		sh("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM node:24-alpine\nRUN apk add --no-cache libgcc mimalloc && ln -s $(ls /usr/lib/libmimalloc.so.* | head -n 1) /usr/lib/libmimalloc.so\n" }),
	]);
	copyLibrary(stage);
	mkdirSync(join(stage, "interop"));
	for (const f of ["package.json", "load.ts", "load-nodes.ts", "load-world.ts"]) copyFileSync(join(root, "interop", f), join(stage, "interop", f));
	await sh("docker", ["create", "--name", name, "--network", "none", "--init", "-e", "ALLIGATOR_LOADTEST=/work", "-e", `ALLIGATOR_PRELOAD=${preload}`, IMAGE, "node", "--no-warnings", `/work/interop/${script}`, ...args]);
	await sh("docker", ["cp", `${stage}/.`, `${name}:/work`]);
	process.exitCode = await new Promise<number>((r) => spawn("docker", ["start", "-a", name], { stdio: ["ignore", "inherit", "inherit"] }).once("close", (c) => r(c ?? 1)));
} finally {
	await sh("docker", ["rm", "-f", name]).catch(() => {});
	rmSync(stage, { recursive: true, force: true });
}
