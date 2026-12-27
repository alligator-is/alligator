/**
 * interop/load.ts, interop/load-nodes.ts and interop/load-net.ts under Linux, in a container without a
 * network: most services run there, and only there the bytes of idle nodes can be counted and packets lost.
 *
 *   node interop/load-docker.ts load  [<arguments of load.ts>]
 *   node interop/load-docker.ts nodes [<arguments of load-nodes.ts>]     e.g. nodes --idle 10
 *   node interop/load-docker.ts net   [<arguments of load-net.ts>]       delay and loss, TCP and QUIC
 *
 * Builds the programs for Linux first (docker-drivers.ts), Rust with optimization, and lets Rust use
 * mimalloc as the Dockerfile of `alligator new` does; `--allocator musl` leaves the one of Alpine.
 * `--allocator static` and `static-mimalloc`: Rust as in the ready-made programs, without and with mimalloc.
 */
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDrivers, copyLibrary, root, sh, type RustKind } from "./docker-drivers.ts";

const SCRIPTS: Record<string, string> = { load: "load.ts", nodes: "load-nodes.ts", net: "load-net.ts" };
const [what = "", ...args] = process.argv.slice(2);
const script = SCRIPTS[what];
if (!script) {
	console.error("usage: node interop/load-docker.ts load|nodes|net [<arguments>]");
	process.exit(2);
}

const IMAGE = "alligator-load";
const own = args.indexOf("--allocator");
const allocator = own >= 0 ? args.splice(own, 2)[1] : "mimalloc";
const kinds: Record<string, RustKind> = { mimalloc: "dynamic", musl: "dynamic", static: "static", "static-mimalloc": "static-mimalloc" };
const rust = kinds[allocator ?? ""];
if (!rust) throw new Error(`--allocator: one of ${Object.keys(kinds).join(", ")}`);
const preload = allocator === "mimalloc" ? "/usr/lib/libmimalloc.so" : "";
const stage = mkdtempSync(join(tmpdir(), "alg-load-docker-"));
const name = `alligator-load-${process.pid}`;
try {
	await Promise.all([
		buildDrivers(stage, ["loadtest"], rust),
		sh("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM node:26-alpine\nRUN apk add --no-cache iproute2 libgcc mimalloc setpriv && ln -s $(ls /usr/lib/libmimalloc.so.* | head -n 1) /usr/lib/libmimalloc.so\n" }),
	]);
	copyLibrary(stage);
	mkdirSync(join(stage, "interop", "quic-spike"), { recursive: true });
	for (const f of ["package.json", "load.ts", "load-nodes.ts", "load-net.ts", "load-world.ts", "quic-spike/net.ts"]) copyFileSync(join(root, "interop", f), join(stage, "interop", f));
	await sh("docker", ["create", "--name", name, "--network", "none", ...(what === "net" ? ["--privileged"] : []), "--init", "-e", "ALLIGATOR_LOADTEST=/work", "-e", `ALLIGATOR_PRELOAD=${preload}`, IMAGE, "node", "--no-warnings", `/work/interop/${script}`, ...args]);
	await sh("docker", ["cp", `${stage}/.`, `${name}:/work`]);
	process.exitCode = await new Promise<number>((r) => spawn("docker", ["start", "-a", name], { stdio: ["ignore", "inherit", "inherit"] }).once("close", (c) => r(c ?? 1)));
} finally {
	await sh("docker", ["rm", "-f", name]).catch(() => {});
	rmSync(stage, { recursive: true, force: true });
}
