/**
 * Mandates for partners across languages (SPEC 8.13, PLANUNG DK20 to DK24), everything on 127.0.0.1.
 *
 * Each language as a node that trusts only its own root, each as a caller with a token of a partner, in both
 * profiles:
 *
 * - Without a mandate the token counts for nothing: the node closes.
 * - With one that covers `echo`, to whose issuer the token is bound, echo is allowed and callback is not, although the token gives everything.
 * - The partner revokes a token of its own, and the node learns it from the caller, whose list it asks for
 *   only because of the mandate: echo is forbidden.
 *
 *   node interop/partner.ts               (builds the test programs first)
 *   node interop/partner.ts --no-build    (from interop/run.ts, which built them)
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fromHex, toHex } from "../js/src/bytes.ts";
import { createIdentity } from "../js/src/identity.ts";
import { signMandate } from "../js/src/mandate.ts";
import { createRoot, inspectToken, issueToken, signRevocation, tokenText } from "../js/src/roots.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];
const PEERS: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [join(root, "js/src/bin/peer.ts")]],
	go: [join(root, `go/bin/peer${exe}`), []],
	rust: [join(root, `target/debug/peer${exe}`), []],
};
const SERVER_SEED = "02".repeat(32);
const CLIENT_SEED = "01".repeat(32);
const DAY = 86_400;

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/peer${exe}`, "./cmd/peer"], "go"],
		["cargo", ["build", "--quiet", "-p", "alligator-is", "--bin", "peer"], ""],
	];
	for (const [cmd, args, cwd] of steps) {
		const r = spawnSync(cmd, args, { cwd: root + cwd, stdio: "inherit" });
		if (r.status !== 0) throw new Error(`build failed: ${cmd} ${args.join(" ")}`);
	}
}

const running = new Set<ChildProcess>();
process.on("exit", () => {
	for (const c of running) c.kill();
});

function start(lang: Lang, args: string[]): ChildProcess {
	const [cmd, base] = PEERS[lang];
	const child = spawn(cmd, [...base, ...args], { stdio: ["ignore", "pipe", "pipe"] });
	running.add(child);
	child.once("exit", () => running.delete(child));
	return child;
}

/** Starts a node; resolves with its address and peer ID from its first line. */
async function serve(lang: Lang, args: string[]): Promise<{ child: ChildProcess; addr: string; peerId: string }> {
	const child = start(lang, ["--listen", "127.0.0.1:0", "--seed", SERVER_SEED, "--level", "0", "--tokens", "0", ...args]);
	child.stderr!.pipe(process.stderr);
	const line = await new Promise<string>((resolve, reject) => {
		createInterface({ input: child.stdout! }).once("line", resolve);
		child.once("exit", (code) => reject(new Error(`${lang} node exited (${code})`)));
	});
	const [, addr, peerId] = line.split(" ");
	return { child, addr: addr!, peerId: peerId! };
}

/** Runs a caller to its end; resolves with what it says. */
function call(lang: Lang, args: string[]): Promise<string> {
	const child = start(lang, ["--seed", CLIENT_SEED, ...args]);
	let out = "";
	child.stdout!.on("data", (d) => (out += d));
	child.stderr!.on("data", (d) => (out += d));
	const timer = setTimeout(() => child.kill(), 30_000);
	return new Promise((resolve) => {
		// not "exit": it may come before the last line of the output is read
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve(code === 0 ? out.trim() : `${out.trim()} (exit ${code})`);
		});
	});
}

type Row = { profile: string; server: Lang; client: Lang; errors: string[] };

async function check(profile: "classic" | "pq", server: Lang): Promise<Row[]> {
	const own = createRoot(fromHex("07".repeat(32)), profile);
	const partner = createRoot(fromHex("08".repeat(32)), profile);
	const holder = createIdentity(fromHex(CLIENT_SEED), profile).peerId;
	const now = Math.floor(Date.now() / 1000);
	const mandate = signMandate(own, { partner: partner.rootId, scope: { prefixes: ["echo"], groups: [], maxDays: 7 }, from: now, until: now + 90 * DAY });
	const issuerPqKey = own.mldsa?.publicKey;
	const s = await serve(server, ["--profile", profile, "--root", toHex(own.rootId), "--admission-ms", "300", "--poll-ms", "300"]);
	const base = ["--connect", s.addr, "--remote", s.peerId, "--profile", profile];
	const callers = await Promise.all(
		langs.map(async (client, i) => {
			const token = await issueToken(partner, { holder, prefixes: [""], expires: new Date((now + (i + 1) * DAY) * 1000), mandateFrom: [own.rootId] });
			const { revocationId } = (await inspectToken(token.token, partner.rootId)).blocks[0]!;
			const errors: string[] = [];
			const expect = async (what: string, want: RegExp, args: string[]) => {
				const out = await call(client, [...base, ...args]);
				if (!want.test(out)) errors.push(`${what}: ${out}`);
			};
			return {
				row: { profile, server, client, errors },
				expect,
				alone: tokenText(token),
				both: tokenText({ ...token, mandates: [{ mandate, ...(issuerPqKey ? { issuerPqKey } : {}) }] }),
				entry: toHex(signRevocation(partner, i + 1, revocationId, now + 7 * DAY)),
			};
		}),
	);
	try {
		for (const c of callers) await c.expect("without a mandate", /^ok closed \d+$/, ["--token", c.alone, "--closed"]);
		// from the first one on the node knows the mandate
		for (const c of callers) {
			await c.expect("with a mandate", /^ok access$/, ["--token", c.both]);
			await c.expect("revoked by the partner", /^ok revoked$/, ["--token", c.both, "--root", toHex(partner.rootId), "--revocation", c.entry]);
		}
	} finally {
		s.child.kill();
	}
	return callers.map((c) => c.row);
}

if (!process.argv.includes("--no-build")) build();

console.log("Mandates: a node that trusts only its own root, a caller with a token of a partner (without a mandate, with it, revoked by the partner):");
const rows = (await Promise.all((["classic", "pq"] as const).flatMap((p) => langs.map((server) => check(p, server))))).flat();
for (const r of rows) console.log(`${r.profile.padEnd(9)}${r.server.padEnd(8)}← ${r.client.padEnd(6)}${r.errors.length ? `ERROR ✗  ${r.errors.join("; ")}` : "ok"}`);
const failed = rows.filter((r) => r.errors.length).length;
console.log(failed ? `${failed} combination(s) failed the check of mandates` : `all ${rows.length} combinations pass the check of mandates`);
process.exit(failed ? 1 : 0);
