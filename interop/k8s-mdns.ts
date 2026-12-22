/**
 * mDNS with real multicast in Kubernetes (PLANUNG 4.6): on Windows the tests listen
 * only on loopback (no firewall prompt, no multicast). Here all three peers run
 * in one pod and find each other via 224.0.0.251:5353.
 *
 *   node interop/k8s-mdns.ts            (context docker-desktop)
 *
 * Builds the Go peer for Linux, the Rust peer in `rust:1-alpine` (musl, static; crates from
 * the local Cargo cache, offline), starts a pod with `node:24-alpine`, copies
 * the peers, js/ and interop/mdns-pod.ts into it, runs the test and deletes the pod.
 */
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const POD = "alligator-mdns";
const CONTEXT = process.env.KUBE_CONTEXT ?? "docker-desktop";

function sh(cmd: string, args: string[], opts: SpawnSyncOptions = {}): string {
	const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr || r.stdout}`);
	return String(r.stdout ?? "");
}
const kube = (...args: string[]) => sh("kubectl", ["--context", CONTEXT, ...args]);

const stage = mkdtempSync(join(tmpdir(), "alligator-k8s-"));
const work = join(stage, "work");
try {
	console.log("Go peer for Linux …");
	sh("go", ["build", "-o", join(work, "peer-go"), "./cmd/peer"], { cwd: root + "go", env: { ...process.env, GOOS: "linux", GOARCH: "amd64", CGO_ENABLED: "0" } });

	console.log("Rust peer in rust:1-alpine …");
	const script = "mkdir -p /usr/local/cargo/registry && cp -r /host-cargo/cache /host-cargo/index /usr/local/cargo/registry/ && cd /src && cargo build --quiet --offline --locked -p alligator-is --bin peer --target-dir /target && cp /target/debug/peer /out/peer-rust";
	sh("docker", ["run", "--rm", "-v", `${root.replace(/[\\/]$/, "")}:/src:ro`, "-v", `${join(homedir(), ".cargo", "registry")}:/host-cargo:ro`, "-v", "alligator-rust-target:/target", "-v", `${work}:/out`, "rust:1-alpine", "sh", "-c", script], { stdio: "inherit" });

	console.log("Assembling files …");
	for (const p of ["src", "node_modules", "package.json"]) cpSync(join(root, "js", p), join(work, "js", p), { recursive: true });
	cpSync(join(root, "interop", "mdns-pod.ts"), join(work, "mdns-pod.ts"));
	for (const f of ["peer-go", "peer-rust"]) chmodSync(join(work, f), 0o755);

	console.log("Starting pod …");
	spawnSync("kubectl", ["--context", CONTEXT, "delete", "pod", POD, "--ignore-not-found", "--wait=true"]);
	kube("run", POD, "--image=node:24-alpine", "--restart=Never", "--command", "--", "sleep", "1800");
	kube("wait", "--for=condition=Ready", `pod/${POD}`, "--timeout=180s");
	// kubectl cp with a relative path (a drive letter would look like a pod name)
	sh("kubectl", ["--context", CONTEXT, "cp", "work", `${POD}:/work`], { cwd: stage });
	kube("exec", POD, "--", "chmod", "755", "/work/peer-go", "/work/peer-rust");
	console.log(`Pod IP: ${kube("get", "pod", POD, "-o", "jsonpath={.status.podIP}")}`);

	const r = spawnSync("kubectl", ["--context", CONTEXT, "exec", POD, "--", "node", "/work/mdns-pod.ts", "/work"], { encoding: "utf8" });
	process.stdout.write(r.stdout ?? "");
	process.stderr.write(r.stderr ?? "");
	process.exitCode = r.status ?? 1;
} finally {
	spawnSync("kubectl", ["--context", CONTEXT, "delete", "pod", POD, "--ignore-not-found", "--wait=false"]);
	rmSync(stage, { recursive: true, force: true });
}
