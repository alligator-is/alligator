/**
 * WebSocket behind a reverse proxy in Docker Desktop (PLANUNG WS.7): nginx with TLS from an own
 * test CA in front of nodes in TS, Go and Rust; the clients may only use port 443. Clients behind
 * a forward proxy (WS.7b): Squid lets only CONNECT to port 443 through.
 *
 *   node interop/docker-ws.ts [--debug]
 *
 * With --debug the container `alligator-ws-debug` keeps running for single steps
 * (docker exec); remove it with `docker rm -f alligator-ws-debug`.
 *
 * Builds at the same time the drivers for Linux (docker-drivers.ts) and the image `alligator-ws`
 * (node:24-alpine with iproute2, iptables, nginx, squid, openssl, ca-certificates), then runs
 * interop/ws-proxy-net.ts in a privileged container (only for namespaces and iptables; nothing
 * leaves the container) and removes it.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDrivers, root, sh } from "./docker-drivers.ts";

const IMAGE = "alligator-ws";

const stage = mkdtempSync(join(tmpdir(), "alligator-ws-"));
try {
	console.log("Treiber für Linux (Go, Rust in rust:1-alpine) und Image …");
	await Promise.all([
		buildDrivers(stage, ["nattest"]),
		sh("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM node:24-alpine\nRUN apk add --no-cache iproute2 iptables nginx squid openssl ca-certificates\n" }),
	]);

	// dereference: in a worktree js/node_modules may be a link to the main checkout
	for (const p of ["src", "node_modules", "package.json"]) cpSync(join(root, "js", p), join(stage, "js", p), { recursive: true, dereference: true });
	cpSync(join(root, "interop", "ws-proxy-net.ts"), join(stage, "ws-proxy-net.ts"));

	if (process.argv.includes("--debug")) {
		spawnSync("docker", ["rm", "-f", "alligator-ws-debug"]);
		await sh("docker", ["run", "-d", "--name", "alligator-ws-debug", "--privileged", IMAGE, "sleep", "7200"]);
		await sh("docker", ["cp", `${stage}/.`, "alligator-ws-debug:/work"]);
		console.log("Container alligator-ws-debug läuft, Dateien in /work");
		process.exitCode = 0; // finally removes the stage, the container has its own copy
	} else {
		console.log("Prüfungen …");
		const r = spawnSync("docker", ["run", "--rm", "--privileged", "-v", `${stage}:/work`, IMAGE, "node", "/work/ws-proxy-net.ts", "/work"], { encoding: "utf8" });
		process.stdout.write(r.stdout ?? "");
		process.stderr.write(r.stderr ?? "");
		process.exitCode = r.status ?? 1;
	}
} finally {
	rmSync(stage, { recursive: true, force: true });
}
