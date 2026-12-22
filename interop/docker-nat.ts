/**
 * NAT test environment in Docker Desktop (PLANUNG 67 step 4b.6, D1): real NATs with
 * iptables in network namespaces of one container.
 *
 *   node interop/docker-nat.ts [--debug]
 *
 * With --debug the container `alligator-nat-debug` keeps running for single steps
 * (docker exec); remove it with `docker rm -f alligator-nat-debug`.
 *
 * Builds the Go driver for Linux, the Rust driver in `rust:1-alpine` (musl, static; crates
 * from the local Cargo cache, offline), the image `alligator-nat` (node:24-alpine with
 * iproute2, iptables, iptables-legacy, ip6tables, miniupnpd), then runs interop/nat-net.ts in a privileged container
 * (only for namespaces and iptables; nothing leaves the container) and removes it.
 */
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const IMAGE = "alligator-nat";

function sh(cmd: string, args: string[], opts: SpawnSyncOptions = {}): string {
	const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr || r.stdout}`);
	return String(r.stdout ?? "");
}

const stage = mkdtempSync(join(tmpdir(), "alligator-nat-"));
try {
	console.log("Go-Treiber für Linux …");
	sh("go", ["build", "-o", join(stage, "nattest-go"), "./cmd/nattest"], { cwd: root + "go", env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" } });

	console.log("Rust-Treiber in rust:1-alpine …");
	const script = "mkdir -p /usr/local/cargo/registry && cp -r /host-cargo/cache /host-cargo/index /usr/local/cargo/registry/ && cd /src && cargo build --quiet --offline --locked -p alligator-is --bin nattest --target-dir /target && cp /target/debug/nattest /out/nattest-rust";
	sh("docker", ["run", "--rm", "-v", `${root.replace(/[\\/]$/, "")}:/src:ro`, "-v", `${join(homedir(), ".cargo", "registry")}:/host-cargo:ro`, "-v", "alligator-rust-target:/target", "-v", `${stage}:/out`, "rust:1-alpine", "sh", "-c", script], { stdio: "inherit" });

	console.log("Image alligator-nat …");
	sh("docker", ["build", "-q", "-t", IMAGE, "-"], { input: "FROM node:24-alpine\nRUN apk add --no-cache iproute2 iptables iptables-legacy ip6tables miniupnpd\n" });

	// dereference: in a worktree js/node_modules may be a link to the main checkout
	for (const p of ["src", "node_modules", "package.json"]) cpSync(join(root, "js", p), join(stage, "js", p), { recursive: true, dereference: true });
	cpSync(join(root, "interop", "nat-net.ts"), join(stage, "nat-net.ts"));
	for (const f of ["nattest-go", "nattest-rust"]) chmodSync(join(stage, f), 0o755);

	if (process.argv.includes("--debug")) {
		spawnSync("docker", ["rm", "-f", "alligator-nat-debug"]);
		sh("docker", ["run", "-d", "--name", "alligator-nat-debug", "--privileged", IMAGE, "sleep", "7200"]);
		sh("docker", ["cp", `${stage}/.`, "alligator-nat-debug:/work"]);
		console.log("Container alligator-nat-debug läuft, Dateien in /work");
		process.exitCode = 0; // finally removes the stage, the container has its own copy
	} else {
		console.log("Szenarien …");
		const r = spawnSync("docker", ["run", "--rm", "--privileged", "-v", `${stage}:/work`, IMAGE, "node", "/work/nat-net.ts", "/work"], { encoding: "utf8" });
		process.stdout.write(r.stdout ?? "");
		process.stderr.write(r.stderr ?? "");
		process.exitCode = r.status ?? 1;
	}
} finally {
	rmSync(stage, { recursive: true, force: true });
}
