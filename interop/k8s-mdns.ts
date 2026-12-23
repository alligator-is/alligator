/**
 * mDNS with real multicast in Kubernetes (PLANUNG 4.6): on Windows the tests listen
 * only on loopback (no firewall prompt, no multicast). Here all three peers run
 * in one pod and find each other via 224.0.0.251:5353.
 *
 *   node interop/k8s-mdns.ts            (context docker-desktop)
 *
 * Builds the Go and the Rust peer for Linux (docker-drivers.ts), starts a pod with
 * `node:24-alpine`, copies the peers, js/ and interop/mdns-pod.ts into it, runs the test and
 * deletes the pod.
 */
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDrivers, root } from "./docker-drivers.ts";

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
	console.log("Peers for Linux (Go, Rust in rust:1-alpine) …");
	mkdirSync(work);
	await buildDrivers(work, ["peer"]);

	console.log("Assembling files …");
	for (const p of ["src", "node_modules", "package.json"]) cpSync(join(root, "js", p), join(work, "js", p), { recursive: true });
	cpSync(join(root, "interop", "mdns-pod.ts"), join(work, "mdns-pod.ts"));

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
