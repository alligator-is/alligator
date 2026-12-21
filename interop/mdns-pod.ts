/**
 * Runs in the pod (interop/k8s-mdns.ts copies it in): mDNS with real multicast
 * (224.0.0.251:5353, PLANUNG 4.6). Starts one server per language with
 * `--mdns multicast` on 0.0.0.0, all three on port 5353 (SO_REUSEADDR). Then every
 * client searches every server via multicast, dials the address (pod IP, not loopback) and calls
 * echo; with a wrong appKey nobody answers.
 *
 *   node mdns-pod.ts <dir>   (containing peer-go, peer-rust and js/)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];
const dir = process.argv[2] ?? "/work";
const cmd = (l: Lang): [string, string[]] => (l === "ts" ? [process.execPath, [`${dir}/js/src/bin/peer.ts`]] : [`${dir}/peer-${l}`, []]);
const seeds: Record<Lang, string> = { ts: "11".repeat(32), go: "12".repeat(32), rust: "13".repeat(32) };

function start(l: Lang, profile: string): Promise<{ child: ChildProcess; peerId: string; line: string }> {
	const [c, base] = cmd(l);
	const child = spawn(c, [...base, "--listen", "0.0.0.0:0", "--seed", seeds[l], "--profile", profile, "--mdns", "multicast"], { stdio: ["ignore", "pipe", "inherit"] });
	return new Promise((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", (line) => resolve({ child, peerId: line.split(" ")[2]!, line }));
		child.once("exit", () => reject(new Error(`${l} server exited`)));
	});
}

function run(l: Lang, args: string[]): Promise<string> {
	const [c, base] = cmd(l);
	const child = spawn(c, [...base, "--seed", "01".repeat(32), ...args]);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	return new Promise((resolve) => child.once("close", () => resolve(out.trim())));
}

let failed = 0;
for (const profile of ["classic", "pq"]) {
	const servers = await Promise.all(langs.map((l) => start(l, profile)));
	try {
		for (const [i, s] of servers.entries()) {
			console.log(`${profile} ${langs[i]}: ${s.line}`);
			for (const c of langs) {
				const out = await run(c, ["--profile", profile, "--mdns-find", s.peerId]);
				const ok = out === "ok mdns addrs=1";
				failed += ok ? 0 : 1;
				console.log(`  ${profile.padEnd(8)}${langs[i]!.padEnd(6)}← ${c.padEnd(6)}${ok ? "ok" : `ERROR ✗  ${out}`}`);
			}
			const wrong = await run(langs[i]!, ["--profile", profile, "--app-key", "anders", "--mdns-find", s.peerId]);
			const ok = wrong === "ok mdns addrs=0";
			failed += ok ? 0 : 1;
			console.log(`  ${profile.padEnd(8)}${langs[i]!.padEnd(6)}wrong appKey: ${ok ? "ok" : `ERROR ✗  ${wrong}`}`);
		}
	} finally {
		for (const s of servers) s.child.kill();
	}
}
console.log(failed === 0 ? "mDNS multicast: all 24 checks passed" : `mDNS multicast: ${failed} errors`);
process.exit(failed === 0 ? 0 : 1);
