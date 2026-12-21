/**
 * Läuft im Pod (interop/k8s-mdns.ts kopiert es hinein): mDNS mit echtem Multicast
 * (224.0.0.251:5353, PLANUNG 4.6). Startet je einen Server pro Sprache mit
 * `--mdns multicast` auf 0.0.0.0, alle drei auf Port 5353 (SO_REUSEADDR). Dann sucht jeder
 * Client jeden Server per Multicast, wählt die Adresse (Pod-IP, nicht Loopback) und ruft
 * echo; mit falschem appKey antwortet keiner.
 *
 *   node mdns-pod.ts <ordner>   (darin peer-go, peer-rust und js/)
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
		child.once("exit", () => reject(new Error(`${l}-Server beendet`)));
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
				console.log(`  ${profile.padEnd(8)}${langs[i]!.padEnd(6)}← ${c.padEnd(6)}${ok ? "ok" : `FEHLER ✗  ${out}`}`);
			}
			const wrong = await run(langs[i]!, ["--profile", profile, "--app-key", "anders", "--mdns-find", s.peerId]);
			const ok = wrong === "ok mdns addrs=0";
			failed += ok ? 0 : 1;
			console.log(`  ${profile.padEnd(8)}${langs[i]!.padEnd(6)}falscher appKey: ${ok ? "ok" : `FEHLER ✗  ${wrong}`}`);
		}
	} finally {
		for (const s of servers) s.child.kill();
	}
}
console.log(failed === 0 ? "mDNS Multicast: alle 24 Prüfungen bestanden" : `mDNS Multicast: ${failed} Fehler`);
process.exit(failed === 0 ? 0 : 1);
