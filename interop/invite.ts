/**
 * Redeeming invitations across languages (PLANUNG step 4c.4, EL9–EL12, EL16): A is the peer
 * of one language with `--config` (group gaeste may call echo, `invite` on), B is a real
 * node of another language (TS `js/src/bin/node.ts`, Go `go/bin/alligator-node`, Rust
 * `alligator run`). Over the local transport A creates the invitation
 * (`admin.invites.create`) and B accepts it (`admin.invites.accept`); then TypeScript takes
 * B's seed and the token from `held/` and checks at A: echo works, callback gives 403.
 * B accepting again gets the same token; another peer with the code gets 403 `invite`.
 * All 3×3 pairs in both profiles.
 *
 *   node interop/invite.ts               (builds the peers and the binaries first)
 *   node interop/invite.ts --no-build    (from interop/run.ts, which built them)
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
	closeRpc,
	connectHello,
	invoke,
	invokeName,
	isCallError,
	LOCAL_PIPE_PREFIX,
	METHOD,
	inviteText,
	parseInvite,
	parseMultiaddr,
	parsePeerIdText,
	type Profile,
	type RpcConn,
	serveRpc,
	toHex,
	tokenRefsOf,
	type Value,
} from "../js/src/main.ts";
import { loadHeld } from "../js/src/node.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = process.platform === "win32" ? ".exe" : "";
const APP_KEY = "interop-invite";

type Lang = "ts" | "go" | "rust";
const langs: Lang[] = ["ts", "go", "rust"];
const PEERS: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [join(root, "js/src/bin/peer.ts")]],
	go: [join(root, `go/bin/peer${exe}`), []],
	rust: [join(root, `target/debug/peer${exe}`), []],
};
const NODES: Record<Lang, [string, string[]]> = {
	ts: [process.execPath, [join(root, "js/src/bin/node.ts")]],
	go: [join(root, `go/bin/alligator-node${exe}`), []],
	rust: [join(root, `target/debug/alligator${exe}`), ["run"]],
};

function build(): void {
	const steps: Array<[string, string[], string]> = [
		["go", ["build", "-o", `bin/peer${exe}`, "./cmd/peer"], "go"],
		["go", ["build", "-o", `bin/alligator-node${exe}`, "./cmd/alligator-node"], "go"],
		["cargo", ["build", "--quiet", "--bins"], ""],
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

/** Starts a program and waits for its first line on stdout. */
async function start(bin: string, args: string[], name: string): Promise<{ child: ChildProcess; line: string }> {
	const child = spawn(bin, args, { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
	running.add(child);
	child.once("exit", () => running.delete(child));
	const line = await new Promise<string>((res, rej) => {
		createInterface({ input: child.stdout! }).once("line", res);
		child.once("exit", () => rej(new Error(`${name} exited`)));
		child.once("error", rej);
	});
	return { child, line };
}

function stop(child: ChildProcess): Promise<void> {
	return new Promise((r) => {
		if (child.exitCode !== null || child.signalCode !== null) return r();
		child.once("exit", () => r());
		child.kill();
	});
}

const localPath = (dir: string, name: string) => (process.platform === "win32" ? `${LOCAL_PIPE_PREFIX}${name}-${randomBytes(6).toString("hex")}` : join(dir, "node.sock"));

/** A node folder with a fresh seed; returns the seed. */
function nodeDir(dir: string, profile: Profile, extra: Record<string, unknown>): Uint8Array {
	mkdirSync(dir, { recursive: true });
	const seed = randomBytes(32);
	writeFileSync(join(dir, "node.seed"), toHex(seed) + "\n");
	writeFileSync(join(dir, "access.datalog"), 'group_right("gaeste", "echo");\n');
	const cfg = { v: 1, seed: "node.seed", appKey: APP_KEY, profile, mdns: false, access: "access.datalog", ...extra };
	writeFileSync(join(dir, "node.json"), JSON.stringify(cfg, null, 2) + "\n");
	return seed;
}

/** A connection with an own identity: over the local transport (admin) or TCP. */
async function client(address: { path: string } | string, profile: Profile, remote: string, seed: Uint8Array = randomBytes(32), tokens: ReturnType<typeof loadHeld> = []): Promise<RpcConn> {
	const at = typeof address === "string" ? { host: address.split(":")[0]!, port: Number(address.split(":")[1]) } : address;
	const sc = await connectHello(at, { profile, appKey: APP_KEY, seed, remote: parsePeerIdText(remote) }, { features: 0n, tokenRefs: tokenRefsOf(tokens) });
	return serveRpc(sc, undefined, { tokens });
}

async function codeOf(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return "ok";
	} catch (e) {
		if (!isCallError(e)) throw e;
		return e.callMessage ? `${e.callCode} ${e.callMessage}` : String(e.callCode);
	}
}

const get = (v: Value, k: string): Value => (v instanceof Map ? v.get(k) : (v as Record<string, Value>)[k])!;

async function pair(a: Lang, b: Lang, profile: Profile): Promise<number> {
	let checks = 0;
	const dir = mkdtempSync(join(tmpdir(), `alligator-invite-${a}-${b}-${profile}-`));
	const children: ChildProcess[] = [];
	const conns: RpcConn[] = [];
	try {
		// A: the peer with node.json
		const aDir = join(dir, "a");
		nodeDir(aDir, profile, { invite: { groups: ["gaeste"] } });
		const aLocal = localPath(aDir, `inv-a-${a}`);
		const [peerBin, peerBase] = PEERS[a];
		const pa = await start(peerBin, [...peerBase, "--config", join(aDir, "node.json"), "--local", aLocal, "--listen", "127.0.0.1:0", "--tokens", "0", "--level", "0"], `peer ${a}`);
		children.push(pa.child);
		const [, aAddr, aPeer] = pa.line.split(" ");

		// B: the node with node.json (listens too, dials A itself)
		const bDir = join(dir, "b");
		const bLocal = localPath(bDir, `inv-b-${b}`);
		const bSeed = nodeDir(bDir, profile, { listen: ["/ip4/127.0.0.1/tcp/0"], local: bLocal });
		const [nodeBin, nodeBase] = NODES[b];
		const nb = await start(nodeBin, [...nodeBase, join(bDir, "node.json"), ...(b === "rust" ? ["--lang", "en"] : [])], `node ${b}`);
		children.push(nb.child);
		const bPeer = b === "rust" ? /node running: (\S+)/.exec(nb.line)![1]! : (JSON.parse(nb.line) as { peer: string }).peer;

		// A creates the invitation (the text carries A's TCP address from the peer's listener)
		const adminA = await client({ path: aLocal }, profile, aPeer!);
		conns.push(adminA);
		const created = await invokeName(adminA, "admin.invites.create", [{ groups: ["gaeste"] }]);
		assert.match(get(created, "text") as string, /^ali1/);
		// the peers have no own record (no addresses in the invite): the listener of A goes in,
		// the code stays the same
		const inv = parseInvite(get(created, "text") as string);
		assert.equal(inv.addrs.length, 0);
		const [host, port] = aAddr!.split(":");
		const text = inviteText({ ...inv, addrs: [parseMultiaddr(`/ip4/${host}/tcp/${port}`)] });
		checks++;

		// B accepts: dials A, $invite, checks the token, keeps it in held/ with .root
		const adminB = await client({ path: bLocal }, profile, bPeer);
		conns.push(adminB);
		const acc = await invokeName(adminB, "admin.invites.accept", [text]);
		assert.equal(toHex(get(acc, "peer") as Uint8Array), toHex(parsePeerIdText(aPeer!)), `${a}→${b}: peer`);
		const ref = toHex(get(acc, "ref") as Uint8Array);
		const rootText = readFileSync(join(bDir, "held", `${ref}.root`), "utf8");
		assert.match(rootText, /^b[a-z2-7]+\n$/);
		checks++;

		// with B's identity and the token from held/: echo works, callback gives 403
		const held = loadHeld(join(bDir, "held"));
		assert.equal(held.length, 1);
		const asB = await client(aAddr!, profile, aPeer!, bSeed, held);
		conns.push(asB);
		assert.equal(await invokeName(asB, "echo", ["hi"]), "hi");
		assert.equal(await codeOf(invokeName(asB, "callback", ["x"])), "403");
		checks++;

		// B again: the same token
		const again = await invokeName(adminB, "admin.invites.accept", [text]);
		assert.equal(toHex(get(again, "ref") as Uint8Array), ref);
		checks++;

		// C with the code: 403 invite
		const c = await client(aAddr!, profile, aPeer!);
		conns.push(c);
		assert.equal(await codeOf(invoke(c, METHOD.invite, [inv.code])), "403 invite");
		checks++;
		return checks;
	} finally {
		for (const x of conns) closeRpc(x);
		for (const x of children) await stop(x);
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	}
}

if (!process.argv.includes("--no-build")) build();
let total = 0;
for (const profile of ["classic", "pq"] as Profile[]) {
	for (const a of langs) {
		for (const b of langs) {
			const n = await pair(a, b, profile);
			console.log(`invite ${profile} A=${a} B=${b}: ${n} checks`);
			total += n;
		}
	}
}
console.log(`invite interop: ${total} checks passed`);
process.exit(0);
