/**
 * Languages of `$describe` across languages (SPEC 7.2, PLANUNG MB2 to MB6), everything on 127.0.0.1.
 *
 * - Each language as client and as server (9 combinations): `echo` of the test peers has its text in
 *   English, German and French. The client asks for the standard text and for several languages
 *   (`--describe`); too long a language and other arguments give 400. The line must be the same.
 * - A node of a draft before 0.QQQ (played here with raw frames): it answers any argument with 400.
 *   Every client asks again with `[]` and gets the standard text.
 * - The distributor of each language (`--balance`) asks that node with `[]` only (MB6).
 *
 *   node interop/describe.ts               (builds the peers first)
 *   node interop/describe.ts --no-build    (from interop/run.ts, which built them)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo, type Server } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fromHex } from "../js/src/bytes.ts";
import type { Value } from "../js/src/cbor.ts";
import { decodeFrames, encodeFrames, type Frame } from "../js/src/frames.ts";
import { createIdentity, peerIdText } from "../js/src/identity.ts";
import { encodeManifest, manifestHash, METHOD } from "../js/src/manifest.ts";
import { acceptHello, recv, send } from "../js/src/transport.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];
const PEERS: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [root + "js/src/bin/peer.ts"]],
	go: [root + `go/bin/peer${exe}`, []],
	rust: [root + `target/debug/peer${exe}`, []],
};
const COMMON = ["--profile", "classic", "--level", "0", "--tokens", "0"];
const CLIENT_SEED = "01".repeat(32);
const SERVER_SEED = "02".repeat(32);
const SERVER_PEER = peerIdText(createIdentity(fromHex(SERVER_SEED), "classic").peerId);

/** What the clients ask for: the empty one is `[]`. */
const ASK = ["", "de", "de-CH", "DE-ch", "fr", "fr-Latn-CA", "pt", "en-GB"];
const EN = "returns the argument";
const DE = "gibt das Argument zurück";
const FR = "renvoie l'argument";
const line = (texts: string[]) => `ok describe ${ASK.map((l, i) => `${l || "-"}=${texts[i]}`).join("; ")}; bad=400,400,400`;

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/peer${exe}`, "./cmd/peer"], "go"],
		["cargo", ["build", "--quiet", "--bins"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

async function startServer(lang: Lang): Promise<{ child: ChildProcess; addr: string }> {
	const [cmd, base] = PEERS[lang];
	const child = spawn(cmd, [...base, "--listen", "127.0.0.1:0", "--seed", SERVER_SEED, ...COMMON], { stdio: ["ignore", "pipe", "inherit"] });
	const first = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", () => reject(new Error(`${lang} server exited`)));
	});
	return { child, addr: first.split(" ")[1]! };
}

function run(lang: Lang, args: string[]): Promise<string> {
	const [cmd, base] = PEERS[lang];
	const child = spawn(cmd, [...base, "--seed", CLIENT_SEED, ...COMMON, ...args]);
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (out += d));
	const timer = setTimeout(() => child.kill(), 30_000);
	return new Promise((resolve) => {
		child.on("close", () => {
			clearTimeout(timer);
			resolve(out.trim());
		});
	});
}

const ask = (lang: Lang, addr: string) => run(lang, ["--connect", addr, "--remote", SERVER_PEER, "--describe", ASK.join(",")]);

/** Arguments of every `$describe` the old node got. */
const asked: Value[][] = [];

/** A node of an older draft: `$manifest` and `$describe` only with `[]`, `lb.work` answers "old". */
async function oldNode(): Promise<{ server: Server; addr: string }> {
	const manifest = encodeManifest([{ name: "lb.work", id: 8, kind: 0 }, { name: "echo", id: 9, kind: 0 }]);
	const answer = (f: Frame & { type: "call" }): Frame => {
		if (f.method === METHOD.describe) asked.push(f.args);
		if (f.method < 8 && f.args.length > 0) return { type: "error", id: f.id, code: 400 };
		if (f.method === METHOD.manifest) return { type: "done", id: f.id, result: manifest };
		if (f.method === METHOD.describe) return { type: "done", id: f.id, result: { echo: { desc: EN } } };
		if (f.method === METHOD.ping) return { type: "done", id: f.id, result: null };
		if (f.method === 8) return { type: "done", id: f.id, result: "old" };
		return { type: "error", id: f.id, code: 404 };
	};
	const handshake = { profile: "classic" as const, appKey: "interop", seed: fromHex(SERVER_SEED) };
	const server = createServer(async (socket) => {
		socket.on("error", () => {});
		try {
			const sc = await acceptHello(socket, { handshake }, { features: 0n, tokenRefs: [], manifestHash: manifestHash(manifest) });
			for (;;) {
				const plain = await recv(sc);
				if (!plain) break;
				const answers = decodeFrames(plain).flatMap((f) => (f.type === "call" ? [answer(f)] : []));
				if (answers.length > 0) await send(sc, encodeFrames(answers));
			}
		} catch {
			socket.destroy();
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	return { server, addr: `127.0.0.1:${(server.address() as AddressInfo).port}` };
}

if (!process.argv.includes("--no-build")) build();

let failed = 0;
let checks = 0;
function check(what: string, got: string, want: string): void {
	checks++;
	if (got === want) return;
	failed++;
	console.log(`  ERROR ✗  ${what}\n    got:      ${got}\n    expected: ${want}`);
}

console.log("Languages of $describe (SPEC 7.2, MB2 to MB6): server, client:");
for (const lang of langs) {
	const s = await startServer(lang);
	try {
		const outs = await Promise.all(langs.map((client) => ask(client, s.addr)));
		outs.forEach((out, i) => check(`${lang} ← ${langs[i]}`, out, line([EN, DE, DE, DE, FR, FR, EN, EN])));
	} finally {
		s.child.kill();
	}
}
const old = await oldNode();
for (const client of langs) {
	asked.length = 0;
	check(`old node ← ${client}`, await ask(client, old.addr), line(ASK.map(() => EN)));
	// each language but none, once with it and once without; then the three wrong ones
	const want = ASK.flatMap((l) => (l === "" ? ["[]"] : [`["${l}"]`, "[]"]));
	check(`old node, questions of ${client}`, asked.slice(0, -3).map((a) => JSON.stringify(a)).join(" "), want.join(" "));
	asked.length = 0;
	const out = await run(client, ["--balance", `${old.addr}=${SERVER_PEER}`, "--calls", "3"]);
	check(`distributor of ${client}`, `${out.split(" states=")[0]} ${JSON.stringify(asked)}`, "balance ok=3 answered=old [[]]");
}
old.server.close();
console.log(failed === 0 ? `  all ${checks} checks passed` : `  ${failed} of ${checks} checks failed`);
process.exit(failed === 0 ? 0 : 1);
