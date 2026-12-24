/**
 * Redeeming invitations across languages (PLANUNG steps 4c.4 and 4c.5, EL9–EL16): A is the peer
 * of one language with `--config` (group visitors may call echo, `invite` on), B is a real
 * node of another language (TS `js/src/bin/node.ts`, Go `go/bin/alligator-node`, Rust
 * `alligator run`). Over the local transport A creates the invitation
 * (`admin.invites.create`) and B accepts it (`admin.invites.accept`); then TypeScript takes
 * B's seed and the token from `held/` and checks at A: echo works, callback gives 403.
 * B accepting again gets the same token; another peer with the code gets 403 `invite`.
 * Then with `confirm` and `mutual`: A's `admin.invites.pending` shows B with the same
 * comparison number as B's accept result, `admin.invites.confirm` lets it through, B's
 * counter-token lands in A's `held/` and A may call the group at B; declining gives B 403,
 * `back` without the bit is ignored and `back` with a wrong holder gives 400.
 * Renewing (4c.6, EL17): `node.invite.renew` gives 403 `not due` while the token is fresh; with
 * A's record moved into the last third, B gets a new token with which echo works, and the
 * record holds both tokens.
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
	openStreamName,
	streamRecv,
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
import { bundleFromValue, bundleValue } from "../js/src/access.ts";
import { issueInviteToken, loadInviteRecords, loadInviteRoot, METHOD_INVITE_RENEW, saveInviteRecord } from "../js/src/invites.ts";
import { loadHeld } from "../js/src/node.ts";
import { fromHex } from "../js/src/bytes.ts";
import { rootIdText } from "../js/src/roots.ts";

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

/** Starts a program and waits for its first `count` lines on stdout. */
async function start(bin: string, args: string[], name: string, count = 1): Promise<{ child: ChildProcess; line: string; lines: string[] }> {
	const child = spawn(bin, args, { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
	running.add(child);
	child.once("exit", () => running.delete(child));
	const lines = await new Promise<string[]>((res, rej) => {
		const got: string[] = [];
		const rl = createInterface({ input: child.stdout! });
		rl.on("line", (l) => {
			got.push(l);
			if (got.length === count) res(got);
		});
		child.once("exit", () => rej(new Error(`${name} exited`)));
		child.once("error", rej);
	});
	return { child, line: lines[0]!, lines };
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
	writeFileSync(join(dir, "access.datalog"), 'group_right("visitors", "echo");\n');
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
		// every accept of B dials anew and leaves its connection open (IE11): more than 4 per peer;
		// in profile pq each new test client needs up to three handshakes (4.1): more than 10/s
		const aSeed = nodeDir(aDir, profile, { invite: { groups: ["visitors"] }, limits: { connectionsPerPeer: 8, handshakeRate: 100 } });
		const aLocal = localPath(aDir, `inv-a-${a}`);
		const [peerBin, peerBase] = PEERS[a];
		const pa = await start(peerBin, [...peerBase, "--config", join(aDir, "node.json"), "--local", aLocal, "--listen", "127.0.0.1:0", "--tokens", "0", "--level", "0"], `peer ${a}`);
		children.push(pa.child);
		const [, aAddr, aPeer] = pa.line.split(" ");

		// B: the node with node.json (listens too, dials A itself)
		const bDir = join(dir, "b");
		const bLocal = localPath(bDir, `inv-b-${b}`);
		const bSeed = nodeDir(bDir, profile, { listen: ["/ip4/127.0.0.1/tcp/0"], local: bLocal, invite: { groups: ["visitors"] }, load: true });
		// group visitors may call node.load.get at B (for A with B's counter-token; a root with a
		// scope never grants admin.*, EL3)
		writeFileSync(join(bDir, "access.datalog"), 'group_right("visitors", "echo");\ngroup_right("visitors", "node.load.get");\n');
		const [nodeBin, nodeBase] = NODES[b];
		const nb = await start(nodeBin, [...nodeBase, join(bDir, "node.json"), ...(b === "rust" ? ["--lang", "en"] : [])], `node ${b}`, b === "rust" ? 2 : 1);
		children.push(nb.child);
		const bPeer = b === "rust" ? /node running: (\S+)/.exec(nb.line)![1]! : (JSON.parse(nb.line) as { peer: string }).peer;
		const bAddr = b === "rust" ? /listening\s+(\S+)/.exec(nb.lines[1]!)![1]! : (JSON.parse(nb.line) as { addresses: string[] }).addresses[0]!;

		// A creates the invitation (the text carries A's TCP address from the peer's listener)
		const adminA = await client({ path: aLocal }, profile, aPeer!);
		conns.push(adminA);
		const created = await invokeName(adminA, "admin.invites.create", [{ groups: ["visitors"] }]);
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

		// B again: the same token; back-groups without the bit mutual: nothing goes back
		const again = await invokeName(adminB, "admin.invites.accept", [text, ["visitors"]]);
		assert.equal(toHex(get(again, "ref") as Uint8Array), ref);
		assert.equal(get(again, "back"), false, `${a}→${b}: back without mutual`);
		checks++;

		// renewing (EL17): fresh 403 not due; in the last third a new token that works
		assert.equal(await codeOf(invoke(asB, METHOD_INVITE_RENEW, [])), "403 not due", `${a}→${b}: renew too early`);
		const rec = loadInviteRecords(aDir)[0]!;
		rec.redeemed[0]!.until = Math.floor(Date.now() / 1000) + 600;
		saveInviteRecord(aDir, rec);
		const renewed = (await invoke(asB, METHOD_INVITE_RENEW, [fromHex(ref)])) as Value[];
		assert.equal(rootIdText(renewed[0] as Uint8Array) + "\n", rootText, `${a}→${b}: renew root`);
		const fresh = bundleFromValue(renewed[1]!)!;
		assert.equal(loadInviteRecords(aDir)[0]!.redeemed[0]!.tokens.length, 2, `${a}→${b}: both tokens in the record`);
		const asB2 = await client(aAddr!, profile, aPeer!, bSeed, [fresh]);
		conns.push(asB2);
		assert.equal(await invokeName(asB2, "echo", ["neu"]), "neu", `${a}→${b}: echo with the renewed token`);
		checks++;

		const withAddr = (t: string) => inviteText({ ...parseInvite(t), addrs: [parseMultiaddr(`/ip4/${host}/tcp/${port}`)] });
		const create = async (o: Record<string, Value>) => withAddr(get(await invokeName(adminA, "admin.invites.create", [{ groups: ["visitors"], ...o }]), "text") as string);
		const waiting = async () => {
			for (let i = 0; i < 200; i++) {
				const st = await openStreamName(adminA, "admin.invites.pending", [false]);
				const items: Value[] = [];
				for (let r = await streamRecv(st); !r.done; r = await streamRecv(st)) items.push(r.value);
				if (items.length > 0) return items;
				await new Promise((res) => setTimeout(res, 25));
			}
			throw new Error("nothing waits");
		};

		// confirm and mutual: A sees B with the same number, confirms; B's counter-token goes back
		const text2 = await create({ confirm: true, mutual: true, label: "interop" });
		const accepting = invokeName(adminB, "admin.invites.accept", [text2, ["visitors"]]);
		const [p] = await waiting();
		assert.equal(toHex(get(p!, "peer") as Uint8Array), toHex(parsePeerIdText(bPeer)), `${a}→${b}: pending peer`);
		assert.equal(get(p!, "label"), "interop");
		assert.equal(await invokeName(adminA, "admin.invites.confirm", [get(p!, "id"), get(p!, "peer"), true]), null);
		const acc2 = await accepting;
		assert.equal(get(acc2, "sas"), get(p!, "sas"), `${a}→${b}: the same comparison number`);
		assert.match(get(acc2, "sas") as string, /^\d{3} \d{3}$/);
		assert.equal(get(acc2, "back"), true);
		checks++;

		// declining: B gets 403 invite
		const text3 = await create({ confirm: true });
		const refusing = codeOf(invokeName(adminB, "admin.invites.accept", [text3]));
		const [q] = await Promise.race([waiting(), refusing.then((r) => { throw new Error(`accept ended early: ${r}`); })]);
		assert.equal(await invokeName(adminA, "admin.invites.confirm", [get(q!, "id"), get(q!, "peer"), false]), null);
		assert.equal(await refusing, "403 invite", `${a}→${b}: declined`);
		checks++;

		// back with a wrong holder (B's own peer ID instead of A's): 400, nothing used
		const text4 = parseInvite(await create({ mutual: true }));
		const rootB = loadInviteRoot(bDir, profile);
		const wrong = await issueInviteToken(rootB, { holder: parsePeerIdText(bPeer), groups: ["visitors"], node: parsePeerIdText(bPeer), validS: 3600 }, Math.floor(Date.now() / 1000));
		const bundle = { token: wrong.token, ...(wrong.seal ? { seal: wrong.seal, rootPqKey: rootB.mldsa!.publicKey } : {}) };
		const d = await client(aAddr!, profile, aPeer!);
		conns.push(d);
		assert.equal(await codeOf(invoke(d, METHOD.invite, [text4.code, [rootB.rootId, bundleValue(bundle)]])), "400 back rejected: holder", `${a}→${b}: wrong holder`);
		checks++;

		// C with the code: 403 invite
		const c = await client(aAddr!, profile, aPeer!);
		conns.push(c);
		assert.equal(await codeOf(invoke(c, METHOD.invite, [inv.code])), "403 invite");
		checks++;

		// A with its counter-token from held/ calls the group at B; more gives 403. A test client
		// with A's key while A runs would be a second connection between A and B, and one of the
		// two is closed as a duplicate (SPEC 5.2, PLANUNG ZBB5): A stops first, and the client
		// tries again until B noticed that its connection to A ended (421 until then)
		const heldA = loadHeld(join(aDir, "held"));
		assert.equal(heldA.length, 1, `${a}→${b}: A keeps B's token`);
		await stop(pa.child);
		let asA: RpcConn | undefined;
		let code = "";
		for (let i = 0; i < 40 && code !== "ok"; i++) {
			if (i > 0) await new Promise((r) => setTimeout(r, 50));
			asA = await client(bAddr, profile, bPeer, aSeed, heldA);
			conns.push(asA);
			code = await codeOf(invokeName(asA, "node.load.get", []));
			if (code !== "ok" && code !== "421") break;
		}
		assert.equal(code, "ok", `${a}→${b}: A calls the group at B`);
		assert.equal(await codeOf(invokeName(asA!, "admin.status", [])), "403");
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
